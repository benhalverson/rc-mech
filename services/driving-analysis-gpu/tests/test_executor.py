import threading
from collections.abc import Generator
from pathlib import Path

import pytest
from driving_analysis_service.geometry_contracts import (
    SubjectSeed,
)
from driving_analysis_service.inference import InferenceFrame
from driving_analysis_service.observation_contracts import (
    SubjectProvenance,
)
from driving_analysis_service.tracking_artifacts import (
    FRAME_MANIFEST_SUFFIX,
    MAX_COMPRESSED_MANIFEST_BYTES,
    OBSERVATION_BUNDLE_SUFFIX,
    OBSERVATION_SEGMENT_SUFFIX,
    PREPARED_BUNDLE_SUFFIX,
    PREPARED_MEDIA_SUFFIX,
    artifact_path,
    bundle_member_path,
    read_artifact,
)
from driving_analysis_service.tracking_contracts import (
    PreparedFrame,
    ProviderCandidate,
    TrackStageAccepted,
    TrackStageRequest,
)

import chassis_notes_gpu_worker.executor as executor_module
from chassis_notes_gpu_worker.contracts import OutputArtifact
from chassis_notes_gpu_worker.executor import (
    ExecutionInput,
    Sam31TrackingExecutor,
    TrackingExecutionError,
    UnsupportedPrecisionError,
    _CancellableProvider,
)
from chassis_notes_gpu_worker.profile import InferenceProfile
from tests.conftest import (
    MANIFEST_BYTES,
    MEDIA_BYTES,
    ArtifactFactory,
    SubmissionFactory,
)


class _Provider:
    def __init__(self, provenance: SubjectProvenance) -> None:
        self._provenance = provenance
        self.is_ready = True
        self.emit_candidate = True
        self.closed_streams = 0

    @property
    def provenance(self) -> SubjectProvenance:
        return self._provenance

    def ready(self, *, timeout_seconds: float | None = None) -> bool:
        assert timeout_seconds in {None, 2.0}
        return self.is_ready

    def track_segment(
        self,
        *,
        seed_frame: InferenceFrame,
        frames: tuple[InferenceFrame, ...],
        seed: SubjectSeed,
        timeout_seconds: float | None = None,
    ) -> Generator[ProviderCandidate]:
        del seed_frame, frames, timeout_seconds
        try:
            if not self.emit_candidate:
                return
            yield ProviderCandidate(
                box=seed.box,
                identityConfidence=1.0,
                visibility="visible",
            )
        finally:
            self.closed_streams += 1


def _frame() -> InferenceFrame:
    return InferenceFrame(
        image_path=Path("000000000000.jpg"),
        provenance=PreparedFrame(
            preparedFrameIndex=0,
            frameIndex=1,
            timestampMs=100,
        ),
    )


def test_cancellable_provider_forwards_provenance_readiness_and_candidates(
    submission_factory: SubmissionFactory,
    artifact_factory: ArtifactFactory,
) -> None:
    submission = submission_factory()
    provider = _Provider(artifact_factory(submission).segment.provenance)
    cancelled = threading.Event()
    wrapped = _CancellableProvider(provider, cancelled)
    frame = _frame()

    assert wrapped.provenance == provider.provenance
    assert wrapped.ready(timeout_seconds=2.0) is True
    stream = wrapped.track_segment(
        seed_frame=frame,
        frames=(frame,),
        seed=submission.tracking_request.subject_seed,
        timeout_seconds=2.0,
    )
    candidate = next(stream)
    stream.close()
    assert candidate.box == submission.tracking_request.subject_seed.box
    assert provider.closed_streams == 1

    provider.emit_candidate = False
    assert (
        list(
            wrapped.track_segment(
                seed_frame=frame,
                frames=(frame,),
                seed=submission.tracking_request.subject_seed,
            )
        )
        == []
    )
    assert provider.closed_streams == 2

    provider.is_ready = False
    assert wrapped.ready() is False
    provider.emit_candidate = True
    cancelled.set()
    assert wrapped.ready() is False
    with pytest.raises(TrackingExecutionError):
        next(
            wrapped.track_segment(
                seed_frame=frame,
                frames=(frame,),
                seed=submission.tracking_request.subject_seed,
            )
        )
    assert provider.closed_streams == 3


class _TrackingService:
    response: TrackStageAccepted | object
    cancel_during_track: threading.Event | None = None
    copied_media: bytes | None = None
    copied_manifest: bytes | None = None

    def __init__(
        self, settings: object, provider: object, *, recover_gap_frames: int = 0
    ) -> None:
        self.settings = settings
        self.provider = provider
        self.recover_gap_frames = recover_gap_frames

    def track(self, request: TrackStageRequest) -> TrackStageAccepted | object:
        settings = self.settings
        prepared_id = request.prepared.prepared_media_id
        _TrackingService.copied_media = read_artifact(
            bundle_member_path(
                settings,
                prepared_id,
                PREPARED_BUNDLE_SUFFIX,
                PREPARED_MEDIA_SUFFIX,
            ),
            max_bytes=request.prepared.byte_count,
        )
        _TrackingService.copied_manifest = read_artifact(
            bundle_member_path(
                settings,
                prepared_id,
                PREPARED_BUNDLE_SUFFIX,
                FRAME_MANIFEST_SUFFIX,
            ),
            max_bytes=MAX_COMPRESSED_MANIFEST_BYTES,
        )
        response = _TrackingService.response
        if isinstance(response, TrackStageAccepted):
            artifact_path(
                settings,
                request.observation_segment_id,
                OBSERVATION_BUNDLE_SUFFIX,
            ).mkdir(mode=0o700)
            output = bundle_member_path(
                settings,
                request.observation_segment_id,
                OBSERVATION_BUNDLE_SUFFIX,
                OBSERVATION_SEGMENT_SUFFIX,
            )
            output.path.write_bytes(b"observations")
        if _TrackingService.cancel_during_track is not None:
            _TrackingService.cancel_during_track.set()
        return response


def _executor(
    profile: InferenceProfile,
    artifact: OutputArtifact,
) -> Sam31TrackingExecutor:
    return Sam31TrackingExecutor(
        profile.model_copy(update={"precision": "bfloat16"}),
        Path("unused-checkpoint.pt"),
        provider=_Provider(artifact.segment.provenance),
    )


def test_executor_reuses_the_preserved_tracking_service_contract(
    tmp_path: Path,
    profile: InferenceProfile,
    submission_factory: SubmissionFactory,
    artifact_factory: ArtifactFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    submission = submission_factory()
    artifact = artifact_factory(submission)
    _TrackingService.response = TrackStageAccepted(
        contractVersion="subject-tracking.v1",
        correlationId=submission.tracking_request.correlation_id,
        outcome="accepted",
        caseId=submission.tracking_request.case_id,
        segment=artifact.segment,
    )
    _TrackingService.cancel_during_track = None
    monkeypatch.setattr(executor_module, "SubjectTrackingService", _TrackingService)
    prepared_media = tmp_path / "prepared.track.mp4"
    frame_manifest = tmp_path / "prepared.frames.json.gz"
    prepared_media.write_bytes(MEDIA_BYTES)
    frame_manifest.write_bytes(MANIFEST_BYTES)

    result = _executor(profile, artifact).execute(
        submission,
        ExecutionInput(prepared_media, frame_manifest),
        tmp_path / "job",
        threading.Event(),
    )

    assert result.artifact == artifact
    assert result.path.read_bytes() == b"observations"
    assert _TrackingService.copied_media == MEDIA_BYTES
    assert _TrackingService.copied_manifest == MANIFEST_BYTES
    service_root = tmp_path / "job" / "execution"
    assert (service_root / "work").is_dir()
    prepared_id = submission.tracking_request.prepared.prepared_media_id
    bundle = service_root / "artifacts" / f"{prepared_id}{PREPARED_BUNDLE_SUFFIX}"
    assert next(bundle.glob(f"*{PREPARED_MEDIA_SUFFIX}")).samefile(prepared_media)
    assert next(bundle.glob(f"*{FRAME_MANIFEST_SUFFIX}")).samefile(frame_manifest)


def test_executor_rejects_cancellation_and_nonaccepted_results(
    tmp_path: Path,
    profile: InferenceProfile,
    submission_factory: SubmissionFactory,
    artifact_factory: ArtifactFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    submission = submission_factory()
    artifact = artifact_factory(submission)
    executor = _executor(profile, artifact)
    inputs = ExecutionInput(tmp_path / "prepared.track.mp4", tmp_path / "frames.gz")
    cancelled = threading.Event()
    cancelled.set()
    with pytest.raises(TrackingExecutionError):
        executor.execute(submission, inputs, tmp_path / "cancelled", cancelled)

    inputs.prepared_media.write_bytes(MEDIA_BYTES)
    inputs.frame_manifest.write_bytes(MANIFEST_BYTES)
    _TrackingService.response = object()
    _TrackingService.cancel_during_track = None
    monkeypatch.setattr(executor_module, "SubjectTrackingService", _TrackingService)
    with pytest.raises(TrackingExecutionError):
        executor.execute(submission, inputs, tmp_path / "rejected", threading.Event())

    _TrackingService.response = TrackStageAccepted(
        contractVersion="subject-tracking.v1",
        correlationId=submission.tracking_request.correlation_id,
        outcome="accepted",
        caseId=submission.tracking_request.case_id,
        segment=artifact.segment,
    )
    cancelled_during_track = threading.Event()
    _TrackingService.cancel_during_track = cancelled_during_track
    with pytest.raises(TrackingExecutionError):
        executor.execute(
            submission,
            inputs,
            tmp_path / "cancelled-during-track",
            cancelled_during_track,
        )


def test_large_prepared_input_uses_disk_scratch_without_another_transfer_copy(
    tmp_path: Path,
    profile: InferenceProfile,
    submission_factory: SubmissionFactory,
    artifact_factory: ArtifactFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    submission = submission_factory()
    job_root = tmp_path / "job"
    job_root.mkdir()
    media = job_root / "prepared.track.mp4"
    # Sparse input exceeds the old tmpfs without allocating 9 GiB in this test.
    with media.open("wb") as stream:
        stream.truncate(9 * 1024**3)
    manifest = job_root / "prepared.frames.json.gz"
    manifest.write_bytes(MANIFEST_BYTES)
    captured = []

    def service(settings: object, _provider: object, **_kwargs: object) -> object:
        captured.append(settings)
        return type("RejectedService", (), {"track": lambda *_args: object()})()

    monkeypatch.setattr(executor_module, "SubjectTrackingService", service)
    with pytest.raises(TrackingExecutionError):
        _executor(profile, artifact_factory(submission)).execute(
            submission, ExecutionInput(media, manifest), job_root, threading.Event()
        )
    (settings,) = captured
    assert settings.work_root == job_root / "execution" / "work"
    prepared_id = submission.tracking_request.prepared.prepared_media_id
    linked = artifact_path(settings, prepared_id, PREPARED_BUNDLE_SUFFIX) / (
        f"{prepared_id}{PREPARED_MEDIA_SUFFIX}"
    )
    assert linked.samefile(media)
    assert linked.stat().st_size == 9 * 1024**3


def test_default_executor_reports_an_uninstalled_checkpoint_unready(
    tmp_path: Path,
    profile: InferenceProfile,
) -> None:
    executor = Sam31TrackingExecutor(
        profile.model_copy(update={"precision": "bfloat16"}), tmp_path / "missing.pt"
    )

    assert executor.ready() is False


@pytest.mark.parametrize("box_prompt", [False, True])
def test_executor_uses_the_profile_prompt_semantics(
    tmp_path: Path,
    profile: InferenceProfile,
    monkeypatch: pytest.MonkeyPatch,
    *,
    box_prompt: bool,
) -> None:
    settings_seen = []

    def create(settings: object) -> object:
        settings_seen.append(settings)
        return object()

    monkeypatch.setattr(executor_module.Sam31InferenceProvider, "create", create)
    Sam31TrackingExecutor(
        profile.model_copy(
            update={
                "precision": "bfloat16",
                "prompt_semantics": (
                    "subject-box-corners.v1"
                    if box_prompt
                    else "subject-box-center-positive-point.v1"
                ),
            }
        ),
        tmp_path / "checkpoint.pt",
    )
    assert len(settings_seen) == 1
    assert settings_seen[0].sam31_box_prompt is box_prompt


@pytest.mark.parametrize(
    ("preprocessing", "message"),
    [
        ("fixed-track-view-motion-crops.v1", "matching consistency calibration"),
        ("fixed-track-view-frames.v1", "matching crop preprocessing"),
    ],
)
def test_executor_rejects_inconsistent_motion_profile(
    profile: InferenceProfile, preprocessing: str, message: str
) -> None:
    inconsistent = profile.model_copy(
        update={
            "precision": "bfloat16",
            "prompt_semantics": "motion-box-proposals.v1",
            "preprocessing": preprocessing,
        }
    )
    with pytest.raises(ValueError, match=message):
        Sam31TrackingExecutor(inconsistent, Path("unused.pt"))


@pytest.mark.parametrize("precision", ["float32", "float16"])
def test_executor_rejects_unsupported_precision_before_loading_provider(
    profile: InferenceProfile,
    precision: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Do not load a model or advertise readiness for a false precision profile."""

    def unexpected_factory(_settings: object) -> None:
        pytest.fail("Unsupported precision must fail before provider creation")

    monkeypatch.setattr(
        executor_module.Sam31InferenceProvider, "create", unexpected_factory
    )
    unsupported = profile.model_copy(update={"precision": precision})
    with pytest.raises(UnsupportedPrecisionError, match="only bfloat16"):
        Sam31TrackingExecutor(unsupported, Path("unused.pt"))
