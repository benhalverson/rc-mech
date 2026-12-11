import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DrivingAnalysis } from './driving-analysis.models';
import { PrivateVideoPlayerCapability } from './private-video-player';
import type { RaceRecording } from './race-recording.models';
import type {
	CorrectionRecordingIdentity,
	ReidentificationContext,
} from './reidentification.models';
import { ReidentificationStore } from './reidentification-store';
import { SubjectBoxEditor } from './subject-box-editor';
import { SubjectReidentification } from './subject-reidentification';
import type { verifiedFrameImage } from './verified-frame-image';

const analysis: DrivingAnalysis = {
	id: 'analysis',
	requestId: 'request',
	carId: 'car',
	driveSessionId: 'drive',
	raceVideoId: 'video',
	approvedTrackMapVersionId: 'map',
	raceWindow: { startTimestampMs: 0, endTimestampMs: 1000 },
	subjectSeed: {
		timestampMs: 100,
		frameIndex: 1,
		identity: 'car',
		box: { x: 0.1, y: 0.1, width: 0.1, height: 0.1 },
	},
	sourceLayout: {
		version: 'fixed-track-view.v1',
		digest: 'a'.repeat(64),
		width: 1920,
		height: 1080,
		trackView: { x: 0, y: 1 / 3, width: 1, height: 2 / 3 },
	},
	lifecycle: 'awaiting-reidentification',
	status: 'awaiting-reidentification',
	stage: 'tracking',
	progress: 99,
	stateVersion: 1,
	createdAt: 'now',
	updatedAt: 'now',
};
const recording: RaceRecording = {
	id: 'video',
	carId: 'car',
	driveSessionId: 'drive',
	fileName: 'Race.mp4',
	contentType: 'video/mp4',
	sizeBytes: 100,
	partSizeBytes: 100,
	status: 'ready',
	uploadedBytes: 100,
	uploadedPartNumbers: [1],
	validationStateVersion: 1,
	media: {
		byteCount: 100,
		durationMs: 1000,
		width: 1920,
		height: 1080,
		videoCodec: 'h264',
		audioCodecs: [],
		containerFormats: ['mp4'],
		decodedFrameCount: 30,
		averageFrameRate: { numerator: 30, denominator: 1 },
		timeBase: { numerator: 1, denominator: 30 },
		sampleAspectRatio: { numerator: 1, denominator: 1 },
		displayAspectRatio: { numerator: 16, denominator: 9 },
		startTimeMs: 0,
		checksumSha256: 'a'.repeat(64),
	},
	validationError: null,
	validatedAt: 'now',
	playbackUrl: '/private-video',
	createdAt: 'now',
	updatedAt: 'now',
	expiresAt: 'later',
	completedAt: 'now',
};
const gap: ReidentificationContext = {
	runId: 'run',
	segmentId: 'segment',
	acceptedDigest: 'a'.repeat(64),
	frames: [{ frameIndex: 15, timestampMs: 500 }],
	gap: { startTimestampMs: 250, reason: 'missing' },
};

const setup = async () => {
	const store = {
		context: signal<ReidentificationContext | null>(gap),
		loading: signal(false),
		readFailed: signal(false),
		outcome: signal<{ status: 'idle' | 'pending' | 'failed' | 'succeeded' }>({
			status: 'idle',
		}),
		/** Supplies gateway presentation metadata without constructing HTTP endpoints. */
		framesFor(identity: CorrectionRecordingIdentity | null) {
			return (this.context()?.frames ?? []).map((frame) => ({
				...frame,
				contentUrl: identity ? `/correction-preview-${frame.frameIndex}` : null,
			}));
		},
		select: vi.fn(),
		correct: vi.fn(),
	};
	TestBed.configureTestingModule({
		imports: [SubjectReidentification],
		providers: [
			{ provide: ReidentificationStore, useValue: store },
			PrivateVideoPlayerCapability,
		],
	});
	const fixture = TestBed.createComponent(SubjectReidentification);
	fixture.componentRef.setInput('analysis', analysis);
	fixture.componentRef.setInput('recording', recording);
	fixture.detectChanges();
	await fixture.whenStable();
	const element: HTMLElement = fixture.nativeElement;
	const input = (selector: string, value: string) => {
		const field = element.querySelector<HTMLInputElement>(selector);
		if (!field) throw new Error('Missing input');
		field.value = value;
		field.dispatchEvent(
			new Event(field.type === 'range' ? 'change' : 'input', { bubbles: true }),
		);
		fixture.detectChanges();
		return field;
	};
	const submit = (loadImage = true) => {
		if (loadImage)
			element.querySelector('img')?.dispatchEvent(new Event('load'));
		element
			.querySelector('form')
			?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
		fixture.detectChanges();
	};
	return { fixture, element, store, input, submit };
};
afterEach(() => {
	vi.restoreAllMocks();
	TestBed.resetTestingModule();
});

describe('SubjectReidentification', () => {
	const playbackSetup = async () => {
		const pause = vi
			.spyOn(HTMLMediaElement.prototype, 'pause')
			.mockImplementation(function (this: HTMLMediaElement) {
				this.dispatchEvent(new Event('pause'));
			});
		const play = vi
			.spyOn(HTMLMediaElement.prototype, 'play')
			.mockImplementation(async function (this: HTMLMediaElement) {
				this.dispatchEvent(new Event('play'));
			});
		const f = await setup();
		const video = f.element.querySelector('video');
		if (!video) throw new Error('Missing recording player');
		const click = (label: string) => {
			const button = Array.from(f.element.querySelectorAll('button')).find(
				(candidate) => candidate.textContent?.trim() === label,
			);
			if (!button) throw new Error(`Missing button: ${label}`);
			button.click();
		};
		return { ...f, video, pause, play, click };
	};
	it.each([
		{ gapTimestampMs: 1500, seekTimestampMs: 1000 },
		{ gapTimestampMs: 5000, seekTimestampMs: 3000 },
	])(
		'plays before the $gapTimestampMs ms gap within the Race window',
		async ({ gapTimestampMs, seekTimestampMs }) => {
			const f = await playbackSetup();
			f.fixture.componentRef.setInput('analysis', {
				...analysis,
				raceWindow: { startTimestampMs: 1000, endTimestampMs: 10_000 },
			});
			f.fixture.componentRef.setInput('recording', {
				...recording,
				media: { ...recording.media, durationMs: 12_000 },
			});
			f.store.context.set({
				...gap,
				gap: { ...gap.gap, startTimestampMs: gapTimestampMs },
			});
			await f.fixture.whenStable();
			f.click('Play from before gap');
			await f.fixture.whenStable();
			expect(f.video.currentTime).toBe(seekTimestampMs / 1000);
			expect(f.play).toHaveBeenCalledOnce();
			expect(f.element.textContent).toContain('Pause recording');
			f.click('Play from before gap');
			expect(f.play).toHaveBeenCalledOnce();
		},
	);
	it('ignores a stale playback click after the gap context clears', async () => {
		const f = await playbackSetup();
		f.video.currentTime = 0.5;
		f.store.context.set(null);
		f.click('Play from before gap');
		expect(f.video.currentTime).toBe(0.5);
		expect(f.play).not.toHaveBeenCalled();
	});
	it.each([550, 650])(
		'selects the first verified frame at or after playback at %s ms',
		async (timestampMs) => {
			const f = await playbackSetup();
			f.store.context.set({
				...gap,
				frames: [
					...gap.frames,
					{ frameIndex: 19, timestampMs: 650 },
					{ frameIndex: 21, timestampMs: 700 },
				],
			});
			await f.fixture.whenStable();
			f.video.currentTime = timestampMs / 1000;
			f.video.dispatchEvent(new Event('timeupdate'));
			f.click('Use this playback frame');
			await f.fixture.whenStable();
			expect(f.pause).toHaveBeenCalled();
			expect(f.element.textContent).toContain(
				'Selected source frame 19 at 650 ms',
			);
			expect(f.element.querySelector('img')?.getAttribute('src')).toBe(
				'/correction-preview-19',
			);
			expect(f.store.correct).not.toHaveBeenCalled();
			f.submit();
			expect(f.store.correct).toHaveBeenCalledWith(
				expect.objectContaining({
					subjectSeed: expect.objectContaining({
						frameIndex: 19,
						timestampMs: 650,
					}),
				}),
			);
		},
	);
	it.each([200, 250, 1000, 1100])(
		'rejects playback at %s ms outside the correction interval',
		async (timestampMs) => {
			const f = await playbackSetup();
			f.fixture.componentRef.setInput('recording', {
				...recording,
				media: { ...recording.media, durationMs: 2000 },
			});
			await f.fixture.whenStable();
			f.video.currentTime = timestampMs / 1000;
			f.video.dispatchEvent(new Event('timeupdate'));
			f.click('Use this playback frame');
			await f.fixture.whenStable();
			expect(f.element.querySelector('[role=alert]')?.textContent).toContain(
				'after the tracking gap, inside the Race window',
			);
			expect(f.element.textContent).toContain(
				'Selected source frame 15 at 500 ms',
			);
			expect(f.store.correct).not.toHaveBeenCalled();
		},
	);
	it('keeps verified-frame slider correction available after playback fails', async () => {
		const f = await playbackSetup();
		f.store.context.set({
			...gap,
			frames: [...gap.frames, { frameIndex: 19, timestampMs: 650 }],
		});
		await f.fixture.whenStable();
		f.play.mockRejectedValueOnce(new Error('Playback unavailable'));
		f.click('Play recording');
		await f.fixture.whenStable();
		expect(f.element.querySelector('[role=alert]')?.textContent).toContain(
			'use the verified-frame slider below',
		);
		f.input('input[type=range]', '1');
		f.submit();
		expect(f.store.correct).toHaveBeenCalledWith(
			expect.objectContaining({
				subjectSeed: expect.objectContaining({
					frameIndex: 19,
					timestampMs: 650,
				}),
			}),
		);
	});
	it('requires the replacement recording/checksum preview to load before confirming', async () => {
		const f = await setup();
		if (!recording.media) throw new Error('Missing validated fixture media');
		const oldImage = f.element.querySelector('img');
		oldImage?.dispatchEvent(new Event('load'));
		f.fixture.detectChanges();
		expect(
			f.element.querySelector<HTMLButtonElement>('button[type=submit]')
				?.disabled,
		).toBe(false);
		const frames = vi
			.spyOn(f.store, 'framesFor')
			.mockReturnValue([
				{ ...gap.frames[0], contentUrl: '/replacement-preview' },
			]);
		f.fixture.componentRef.setInput('recording', {
			...recording,
			id: 'replacement',
			media: { ...recording.media, checksumSha256: 'b'.repeat(64) },
		});
		f.fixture.detectChanges();
		expect(frames).toHaveBeenCalledWith({
			recordingId: 'replacement',
			checksumSha256: 'b'.repeat(64),
		});
		expect(f.element.querySelector('img')?.getAttribute('src')).toBe(
			'/replacement-preview',
		);
		oldImage?.dispatchEvent(new Event('load'));
		oldImage?.dispatchEvent(new Event('error'));
		f.fixture.detectChanges();
		expect(
			f.element.querySelector<HTMLButtonElement>('button[type=submit]')
				?.disabled,
		).toBe(true);
		f.element.querySelector('img')?.dispatchEvent(new Event('load'));
		f.fixture.detectChanges();
		expect(
			f.element.querySelector<HTMLButtonElement>('button[type=submit]')
				?.disabled,
		).toBe(false);
	});
	it('has no preview or readiness when accepted frame metadata is unavailable', async () => {
		const f = await setup();
		f.store.context.set(null);
		const presentation = f.fixture.componentInstance as unknown as {
			draft(): { frameIndex: number; timestampMs: number };
			previewUrl(): string | null;
			frameReady(): boolean;
		};
		expect(presentation.draft()).toEqual({ frameIndex: 0, timestampMs: 0 });
		expect(presentation.previewUrl()).toBeNull();
		expect(presentation.frameReady()).toBe(false);
	});
	it('keeps current failure and readiness unchanged by stale image callbacks', async () => {
		const f = await setup();
		const presentation = f.fixture.componentInstance as unknown as {
			frameImage: ReturnType<typeof verifiedFrameImage>;
		};

		f.store.context.set({
			...gap,
			frames: [...gap.frames, { frameIndex: 19, timestampMs: 650 }],
		});
		f.fixture.detectChanges();
		const oldImage = f.element.querySelector('img');
		const oldAttempt = presentation.frameImage.images()[0];
		if (!oldAttempt) throw new Error('Missing image attempt');
		f.input('input[type=range]', '1');
		const currentImage = f.element.querySelector('img');
		expect(currentImage).not.toBe(oldImage);
		presentation.frameImage.loaded(oldAttempt);
		f.fixture.detectChanges();
		expect(
			f.element.querySelector<HTMLButtonElement>('button[type=submit]')
				?.disabled,
		).toBe(true);
		currentImage?.dispatchEvent(new Event('error'));
		f.fixture.detectChanges();
		presentation.frameImage.loaded(oldAttempt);
		presentation.frameImage.error(oldAttempt);
		f.fixture.detectChanges();
		expect(f.element.textContent).toContain(
			'exact frame image could not be loaded',
		);
		Array.from(f.element.querySelectorAll('button'))
			.find((button) => button.textContent?.includes('Retry frame image'))
			?.click();
		f.fixture.detectChanges();
		f.element.querySelector('img')?.dispatchEvent(new Event('load'));
		presentation.frameImage.error(oldAttempt);
		f.fixture.detectChanges();
		expect(
			f.element.querySelector<HTMLButtonElement>('button[type=submit]')
				?.disabled,
		).toBe(false);
	});
	it('uses the exact source frame image and waits for it before accepting a correction', async () => {
		const f = await setup();
		const context = { ...gap, frames: [{ frameIndex: 10, timestampMs: 333 }] };
		f.store.context.set(context);
		f.fixture.detectChanges();
		const image = f.element.querySelector('img');
		expect(image?.getAttribute('src')).toBe('/correction-preview-10');
		f.submit(false);
		expect(f.store.correct).not.toHaveBeenCalled();
		image?.dispatchEvent(new Event('error'));
		f.fixture.detectChanges();
		f.submit(false);
		expect(f.store.correct).not.toHaveBeenCalled();
		expect(f.element.textContent).toContain(
			'exact frame image could not be loaded',
		);
		const retry = Array.from(f.element.querySelectorAll('button')).find(
			(button) => button.textContent?.includes('Retry frame image'),
		);
		expect(retry).toBeDefined();
		retry?.click();
		f.fixture.detectChanges();
		f.element.querySelector('img')?.dispatchEvent(new Event('load'));
		f.fixture.detectChanges();
		f.submit();
		expect(f.store.correct).toHaveBeenCalledWith(
			expect.objectContaining({
				subjectSeed: expect.objectContaining({
					frameIndex: 10,
					timestampMs: 333,
				}),
			}),
		);
	});
	it('retries the immutable saved correction after remount and ignores stale clicks', async () => {
		const f = await setup();
		const saved = {
			...gap,
			pendingCorrection: {
				correctionId: 'saved',
				subjectSeed: {
					...analysis.subjectSeed,
					timestampMs: 500,
					frameIndex: 15,
				},
			},
		};
		f.store.context.set(saved);
		f.fixture.detectChanges();
		const button = f.element.querySelector<HTMLButtonElement>('button');
		if (!button) throw new Error('Missing retry');
		button.click();
		expect(f.store.correct).toHaveBeenCalledWith({
			analysisId: analysis.id,
			context: saved,
			subjectSeed: saved.pendingCorrection.subjectSeed,
		});
		f.store.context.set(gap);
		button.click();
		f.store.context.set(null);
		button.click();
		expect(f.store.correct).toHaveBeenCalledOnce();
	});
	it('supports Angular property fallbacks for both editor model outputs', async () => {
		const f = await setup();
		const editor = f.fixture.debugElement.query(By.directive(SubjectBoxEditor))
			.componentInstance as SubjectBoxEditor;
		const propertyFallback = f.fixture.componentInstance as unknown as {
			box: DrivingAnalysis['subjectSeed']['box'];
			boxValid: boolean;
		};
		propertyFallback.box = analysis.subjectSeed.box;
		editor.box.set({ ...analysis.subjectSeed.box, width: 0.2 });
		expect(propertyFallback.box.width).toBe(0.2);
		propertyFallback.boxValid = true;
		editor.valid.set(false);
		expect(propertyFallback.boxValid).toBe(false);
	});
	it('initializes and submits the only manifest frame without a slider input', async () => {
		const f = await setup();
		expect(f.element.textContent).toContain('250 ms (missing)');
		expect(f.element.textContent).toContain(gap.acceptedDigest);
		const image = f.element.querySelector('img');
		if (!image) throw new Error('Missing source frame');
		expect(
			f.element.querySelector<HTMLInputElement>('input[type=range]')?.max,
		).toBe('0');
		expect(image.getAttribute('src')).toContain('/correction-preview-15');
		f.submit();
		expect(f.store.correct).toHaveBeenCalledWith({
			analysisId: analysis.id,
			context: gap,
			subjectSeed: {
				...analysis.subjectSeed,
				timestampMs: 500,
				frameIndex: 15,
			},
		});
		f.fixture.componentRef.setInput('analysis', { ...analysis, progress: 98 });
		f.fixture.detectChanges();
		expect(f.element.textContent).toContain('frame 15 at 500 ms');
		const range =
			f.element.querySelector<HTMLInputElement>('input[type=range]');
		if (!range) throw new Error('Missing range');
		Object.defineProperty(range, 'valueAsNumber', { value: Number.NaN });
		range.dispatchEvent(new Event('change'));
		expect(image.getAttribute('src')).toContain('/correction-preview-15');
	});
	it('loads exact selected frames and resets to the first frame of a subsequent gap', async () => {
		const f = await setup();
		f.store.context.set({
			...gap,
			frames: [...gap.frames, { frameIndex: 19, timestampMs: 650 }],
		});
		f.fixture.detectChanges();
		f.input('input[type=range]', '1');
		expect(f.element.querySelector('img')?.getAttribute('src')).toContain(
			'/correction-preview-19',
		);
		f.store.context.set({
			...gap,
			segmentId: 'next',
			frames: [{ frameIndex: 21, timestampMs: 700 }],
		});
		f.fixture.detectChanges();
		expect(
			f.element.querySelector<HTMLInputElement>('input[type=range]')?.value,
		).toBe('0');
		expect(f.element.querySelector('img')?.getAttribute('src')).toContain(
			'/correction-preview-21',
		);
		f.submit();
		expect(f.store.correct).toHaveBeenCalledWith(
			expect.objectContaining({
				subjectSeed: expect.objectContaining({
					frameIndex: 21,
					timestampMs: 700,
				}),
			}),
		);
	});
	it('rejects stale, nonfinite, out-of-window, invalid-frame, and invalid-box input with focus', async () => {
		const f = await setup();
		f.store.context.set({
			...gap,
			frames: [{ frameIndex: -1, timestampMs: 500 }],
		});
		f.fixture.detectChanges();
		f.submit();
		expect(f.store.correct).not.toHaveBeenCalled();
		expect(document.activeElement?.getAttribute('type')).toBe('range');
		f.store.context.set({ ...gap, frames: [] });
		f.submit();
		f.store.context.set(gap);
		f.fixture.detectChanges();
		f.store.context.set({
			...gap,
			frames: [{ frameIndex: 15, timestampMs: 250 }],
		});
		f.input('input[type=range]', '0');
		f.submit();
		f.store.context.set({
			...gap,
			frames: [{ frameIndex: 15, timestampMs: 1000 }],
		});
		f.input('input[type=range]', '0');
		f.submit();
		f.store.context.set(gap);
		f.input('input[type=range]', '0');
		const editor = f.fixture.debugElement.query(By.directive(SubjectBoxEditor))
			.componentInstance as SubjectBoxEditor;
		editor.box.set({ ...analysis.subjectSeed.box, width: 0.2 });
		editor.valid.set(false);
		f.submit();
		editor.valid.set(true);
		f.fixture.componentRef.setInput('recording', { ...recording, media: null });
		f.fixture.detectChanges();
		f.submit();
		f.fixture.componentRef.setInput('recording', recording);
		f.fixture.detectChanges();
		f.store.context.set(null);
		f.element
			.querySelector('form')
			?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
		expect(f.store.correct).not.toHaveBeenCalled();
		f.fixture.detectChanges();
		expect(f.element.textContent).toContain('no unresolved tracking gap');
	});
	it('renders loading, read failure, pending, failure, and success accessibly', async () => {
		const f = await setup();
		f.store.context.set({ ...gap, frames: [] });
		f.fixture.detectChanges();
		expect(f.element.querySelector('[role=status]')?.textContent).toContain(
			'No later prepared frames',
		);
		f.store.context.set(gap);
		f.store.loading.set(true);
		f.fixture.detectChanges();
		expect(f.element.querySelector('[role=status]')?.textContent).toContain(
			'Loading',
		);
		f.store.loading.set(false);
		f.store.readFailed.set(true);
		f.fixture.detectChanges();
		expect(f.element.querySelector('[role=alert]')?.textContent).toContain(
			'could not be loaded',
		);
		f.store.readFailed.set(false);
		f.store.outcome.set({ status: 'pending' });
		f.fixture.detectChanges();
		expect(
			f.element.querySelector<HTMLButtonElement>('button[type=submit]')
				?.disabled,
		).toBe(true);
		f.store.outcome.set({ status: 'failed' });
		f.fixture.detectChanges();
		expect(f.element.querySelector('[role=alert]')?.textContent).toContain(
			'Retry the same frame',
		);
		f.store.outcome.set({ status: 'succeeded' });
		f.fixture.detectChanges();
		expect(f.element.querySelector('[role=status]')?.textContent).toContain(
			'accepted',
		);
	});
});
