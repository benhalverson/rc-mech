import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
	trackingExecutionAttempt,
	trackingRun,
	trackingSegment,
} from '../../schema';
import {
	ATTEMPT_ID,
	inferenceProfileFixture,
	LEASE_ID,
	PREPARED_ID,
	PROFILE_DIGEST,
	RUN_ID,
	SEGMENT_ID,
	submissionFixture,
	TRANSFER_ID,
} from '../../testing/driving-analysis-tracking-fixtures';
import {
	preparationDigestFixture,
	preparedDescriptorFixture,
	preparedObjectsFixture,
	trackingRunInputFixture,
} from '../../testing/prepared-track-view-fixtures';
import { createSqliteD1, type SqliteD1Fixture } from '../../testing/sqlite-d1';
import type {
	AcceptTrackingArtifactCommand,
	ActivateTrackingAttemptCommand,
	CreateTrackingRunCommand,
	CreateTrackingSegmentCommand,
	PrepareTrackingTransferGrantCommand,
} from './authority-contracts';
import { PreparedTrackViewAuthority } from './prepared-track-view-authority';
import {
	TrackingAuthority,
	TrackingAuthorityError,
} from './tracking-authority';

const ANALYSIS_ID = 'analysis-1';
const OWNER_ID = 'owner-1';
const WORKFLOW_ID = 'workflow-1';
const NOW = '2026-08-16T20:00:00.000Z';
const LATER = '2026-08-16T20:01:00.000Z';
const SECOND_RUN_ID = '88888888-8888-4888-8888-888888888888';
const SECOND_SEGMENT_ID = '99999999-9999-4999-8999-999999999999';
const SECOND_ATTEMPT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SECOND_LEASE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ARTIFACT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const REIDENTIFICATION_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const OTHER_TRANSFER_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const INPUT_DIGEST =
	'b9fcffe729ec029ce020dc5e1583d9573579d6576ffd8bfc036e05ca77b8f133';

const migrationDirectory = resolve(
	dirname(fileURLToPath(import.meta.url)),
	'../../../migrations',
);
const migrations = [
	'0019_tracking_authority.sql',
	'0020_immutable_track_view.sql',
	'0022_tracking_artifact_publication.sql',
	'0034_tracking_availability.sql',
	'0036_analysis_lifecycle.sql',
]
	.map((name) => readFileSync(resolve(migrationDirectory, name), 'utf8'))
	.join('\n');

let fixture: SqliteD1Fixture | undefined;

afterEach(() => {
	fixture?.close();
	fixture = undefined;
	vi.restoreAllMocks();
});

const authorityFixture = () => {
	fixture = createSqliteD1();
	fixture.exec(migrations);
	return {
		authority: new TrackingAuthority(fixture.database),
		preparedAuthority: new PreparedTrackViewAuthority(fixture.database),
		database: fixture.database,
	};
};

const runCommand = (
	overrides: Partial<CreateTrackingRunCommand> = {},
): CreateTrackingRunCommand => ({
	runId: RUN_ID,
	analysisId: ANALYSIS_ID,
	ownerId: OWNER_ID,
	sequence: 1,
	workflowId: WORKFLOW_ID,
	profile: inferenceProfileFixture(),
	inputDigest: INPUT_DIGEST,
	createdAt: NOW,
	...overrides,
});

const seedPreparedTrackView = async (
	value: ReturnType<typeof authorityFixture>,
) => {
	await value.preparedAuthority.pinRunInput({
		ownerId: OWNER_ID,
		input: trackingRunInputFixture(),
		createdAt: NOW,
	});
	await value.preparedAuthority.acceptPreparedTrackView({
		ownerId: OWNER_ID,
		runId: RUN_ID,
		expectedRunVersion: 1,
		expectedInputDigest: INPUT_DIGEST,
		descriptor: preparedDescriptorFixture(
			preparationDigestFixture(trackingRunInputFixture(), PREPARED_ID),
			PREPARED_ID,
		),
		objects: preparedObjectsFixture(PREPARED_ID),
		deleteAfter: '2026-08-17T20:00:00.000Z',
		createdAt: NOW,
	});
};

const segmentCommand = (
	overrides: Partial<CreateTrackingSegmentCommand> = {},
): CreateTrackingSegmentCommand => ({
	ownerId: OWNER_ID,
	runId: RUN_ID,
	segmentId: SEGMENT_ID,
	order: 0,
	seed: {
		kind: 'initial',
		sourceId: null,
		value: submissionFixture().trackingRequest.subjectSeed,
	},
	preparedMediaId: PREPARED_ID,
	specificationVersion: 'tracking-segment-spec.v1',
	availabilityDeadlineAt: 2_000_000_000,
	createdAt: NOW,
	...overrides,
});

const firstSegmentCommand = () => ({
	...segmentCommand(),
	analysisId: ANALYSIS_ID,
	workflowId: WORKFLOW_ID,
});

const attemptCommand = (
	overrides: Partial<ActivateTrackingAttemptCommand> = {},
): ActivateTrackingAttemptCommand => ({
	ownerId: OWNER_ID,
	runId: RUN_ID,
	segmentId: SEGMENT_ID,
	attemptId: ATTEMPT_ID,
	leaseId: LEASE_ID,
	fence: 7,
	expectedCurrentAttemptId: null,
	createdAt: NOW,
	...overrides,
});

const attemptWitness = () => ({
	ownerId: OWNER_ID,
	runId: RUN_ID,
	segmentId: SEGMENT_ID,
	attemptId: ATTEMPT_ID,
	leaseId: LEASE_ID,
	fence: 7,
});

const artifactCommand = (
	overrides: Partial<AcceptTrackingArtifactCommand> = {},
): AcceptTrackingArtifactCommand => {
	const command = {
		ownerId: OWNER_ID,
		runId: RUN_ID,
		segmentId: SEGMENT_ID,
		attemptId: ATTEMPT_ID,
		leaseId: LEASE_ID,
		fence: 7,
		profileDigest: PROFILE_DIGEST,
		specificationDigest: '4'.repeat(64),
		transferRequestId: TRANSFER_ID,
		artifactId: ARTIFACT_ID,
		checksumSha256: 'a'.repeat(64),
		contractDigest: 'b'.repeat(64),
		byteCount: 20,
		outcome: 'completed' as const,
		gap: null,
		firstTimestampMs: 100,
		lastTimestampMs: 300,
		createdAt: LATER,
		...overrides,
	};
	return {
		...command,
		acceptedObjectKey:
			overrides.acceptedObjectKey ??
			`tracking-evidence/${command.runId}/${command.segmentId}/${command.attemptId}/subject-observations.json.gz`,
	};
};

const createSegmentAuthority = async () => {
	const value = authorityFixture();
	await value.authority.createRun(runCommand());
	await seedPreparedTrackView(value);
	const segment = await value.authority.createSegment(segmentCommand());
	return { ...value, segment };
};

const createAttemptAuthority = async () => {
	const value = await createSegmentAuthority();
	const attempt = await value.authority.activateAttempt(attemptCommand());
	return { ...value, attempt };
};

const transferGrantCommand = (
	specificationDigest: string,
	overrides: Partial<PrepareTrackingTransferGrantCommand> = {},
): PrepareTrackingTransferGrantCommand => ({
	...attemptWitness(),
	profileDigest: PROFILE_DIGEST,
	specificationDigest,
	transferRequestId: TRANSFER_ID,
	role: 'prepared-media',
	method: 'GET',
	requestedAt: NOW,
	...overrides,
});

const makeOutputReady = async (authority: TrackingAuthority) => {
	await authority.transitionAttempt({
		...attemptWitness(),
		expectedState: 'active',
		nextState: 'processing',
		progress: 20,
		safeFailureCode: null,
		updatedAt: LATER,
	});
	return authority.transitionAttempt({
		...attemptWitness(),
		expectedState: 'processing',
		nextState: 'output-ready',
		progress: 90,
		safeFailureCode: null,
		updatedAt: LATER,
	});
};

const preparePromotion = async (
	authority: TrackingAuthority,
	specificationDigest: string,
	commandOverrides: Partial<AcceptTrackingArtifactCommand> = {},
) => {
	const command = artifactCommand({
		specificationDigest,
		...commandOverrides,
	});
	await authority.authorizeTransferGrant(
		transferGrantCommand(specificationDigest, {
			role: 'observation-artifact',
			method: 'PUT',
		}),
	);
	const promotion = await authority.recordArtifactPromotion({
		...attemptWitness(),
		profileDigest: PROFILE_DIGEST,
		specificationDigest,
		transferRequestId: TRANSFER_ID,
		artifactId: command.artifactId,
		stagingObjectKey: `tracking-staging/${ATTEMPT_ID}/${TRANSFER_ID}/subject-observations.json.gz`,
		acceptedObjectKey: command.acceptedObjectKey,
		checksumSha256: command.checksumSha256,
		contractDigest: command.contractDigest,
		byteCount: command.byteCount,
		deleteAfter: '2026-08-17T20:01:00.000Z',
		createdAt: command.createdAt,
	});
	await authority.markArtifactPromotionReady({
		...attemptWitness(),
		artifactId: command.artifactId,
		expectedVersion: promotion.version,
		updatedAt: command.createdAt,
	});
	return command;
};

const expectAuthorityError = async (
	promise: Promise<unknown>,
	code: TrackingAuthorityError['code'],
) => {
	await expect(promise).rejects.toMatchObject({
		name: 'TrackingAuthorityError',
		code,
	});
};

describe('TrackingAuthority', () => {
	test('a cancellation winning the segment insert prevents new immutable work', async () => {
		const value = authorityFixture();
		await value.authority.createRun(runCommand());
		await seedPreparedTrackView(value);
		const prepare = value.database.prepare.bind(value.database);
		vi.spyOn(value.database, 'prepare').mockImplementation((query) => {
			if (query.startsWith('insert into "tracking_segment"'))
				fixture?.exec(
					"UPDATE tracking_run SET status = 'cancelled', version = version + 1, completed_at = '2026-08-16T20:01:00.000Z'",
				);
			return prepare(query);
		});
		await expect(
			value.authority.createSegment(segmentCommand()),
		).rejects.toMatchObject({ code: 'CONFLICT' });
		expect(
			await value.database.prepare('SELECT id FROM tracking_segment').all(),
		).toMatchObject({ results: [] });
	});
	test('applies nullable availability fields to populated legacy records without changing their authority', async () => {
		const { authority, database } = await createAttemptAuthority();
		await database
			.prepare('ALTER TABLE tracking_segment DROP COLUMN wait_reason')
			.run();
		await database
			.prepare('ALTER TABLE tracking_run DROP COLUMN safe_failure_code')
			.run();
		fixture?.exec(
			readFileSync(
				resolve(migrationDirectory, '0034_tracking_availability.sql'),
				'utf8',
			),
		);
		expect(
			await authority.workflowContext({
				ownerId: OWNER_ID,
				analysisId: ANALYSIS_ID,
				workflowId: WORKFLOW_ID,
				runId: RUN_ID,
				segmentId: SEGMENT_ID,
			}),
		).toMatchObject({ attempt: { attemptId: ATTEMPT_ID, fence: 7 } });
		expect(
			await authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({
			lifecycle: 'running',
			waitReason: null,
			safeFailureCode: null,
		});
	});

	test('rejects stale wait and deadline commands without counting provider progress as accepted evidence', async () => {
		const { authority, segment } = await createAttemptAuthority();
		const identity = {
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			workflowId: WORKFLOW_ID,
			runId: RUN_ID,
			segmentId: SEGMENT_ID,
			expectedCurrentAttemptId: ATTEMPT_ID,
		};
		await authority.transitionAttempt({
			...attemptWitness(),
			expectedState: 'active',
			nextState: 'processing',
			progress: 75,
			safeFailureCode: null,
			updatedAt: LATER,
		});
		await expectAuthorityError(
			authority.setWaitReason({
				...identity,
				expectedCurrentAttemptId: null,
				waitReason: 'waiting-for-provider',
			}),
			'STALE_AUTHORITY',
		);
		await expectAuthorityError(
			authority.expireAvailability({
				...identity,
				expiredAt: segment.availabilityDeadlineAt - 1,
			}),
			'STALE_AUTHORITY',
		);
		await authority.setWaitReason({
			...identity,
			waitReason: 'waiting-for-provider',
		});
		expect(
			await authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({ lifecycle: 'queued', progress: 0 });
		await authority.expireAvailability({
			...identity,
			expiredAt: segment.availabilityDeadlineAt,
		});
		await expectAuthorityError(
			authority.setWaitReason({ ...identity, waitReason: null }),
			'STALE_AUTHORITY',
		);
		expect(
			await authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({
			lifecycle: 'failed',
			progress: 0,
			safeFailureCode: 'TRACKING_PROVIDER_UNAVAILABLE',
		});
	});

	test('keeps a later segment wait running after accepting evidence', async () => {
		const { authority, segment } = await createAttemptAuthority();
		await makeOutputReady(authority);
		const artifact = await preparePromotion(
			authority,
			segment.specificationDigest,
		);
		await authority.acceptArtifact(artifact);
		await authority.createSegment(
			segmentCommand({
				segmentId: SECOND_SEGMENT_ID,
				order: 1,
				seed: {
					kind: 'reidentification',
					sourceId: REIDENTIFICATION_ID,
					value: {
						...submissionFixture().trackingRequest.subjectSeed,
						timestampMs: 200,
					},
				},
			}),
		);
		await authority.setWaitReason({
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			workflowId: WORKFLOW_ID,
			runId: RUN_ID,
			segmentId: SECOND_SEGMENT_ID,
			expectedCurrentAttemptId: null,
			waitReason: 'waiting-for-capacity',
		});
		expect(
			await authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({
			lifecycle: 'running',
			stage: 'tracking',
			progress: 99,
			waitReason: 'waiting-for-capacity',
		});
	});
	test('records deadline expiry without an acquired attempt and replays the safe failure', async () => {
		const { authority, segment } = await createSegmentAuthority();
		const command = {
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			runId: RUN_ID,
			workflowId: WORKFLOW_ID,
			segmentId: SEGMENT_ID,
			expectedCurrentAttemptId: null,
			expiredAt: segment.availabilityDeadlineAt,
		};
		await authority.expireAvailability(command);
		await authority.expireAvailability(command);
		expect(
			await authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({
			lifecycle: 'failed',
			progress: 0,
			waitReason: null,
			safeFailureCode: 'TRACKING_PROVIDER_UNAVAILABLE',
		});
	});

	test('failure replay does not postpone terminal prepared-media retention', async () => {
		const { authority, preparedAuthority } = await createSegmentAuthority();
		const expiredAt = Date.parse(LATER);
		const command = {
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			runId: RUN_ID,
			workflowId: WORKFLOW_ID,
			segmentId: SEGMENT_ID,
			expectedCurrentAttemptId: null,
			expiredAt,
		};
		await authority.expireAvailability(command);
		await authority.expireAvailability({
			...command,
			expiredAt: expiredAt + 60 * 60 * 1000,
		});
		expect(
			await preparedAuthority.cleanupCandidates(
				new Date(expiredAt + 24 * 60 * 60 * 1000).toISOString(),
				LATER,
			),
		).toEqual([
			expect.objectContaining({ runId: RUN_ID, preparedMediaId: PREPARED_ID }),
		]);
	});

	test('fails unavailable output authority before the deadline and fences the run while retaining its original attempt', async () => {
		const { authority, database } = await createAttemptAuthority();
		const command = {
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			runId: RUN_ID,
			workflowId: WORKFLOW_ID,
			segmentId: SEGMENT_ID,
			expectedCurrentAttemptId: ATTEMPT_ID,
			failedAt: Date.parse(LATER),
		};
		await expectAuthorityError(
			authority.failUnavailableOutput(command),
			'STALE_AUTHORITY',
		);
		await makeOutputReady(authority);
		await expectAuthorityError(
			authority.failUnavailableOutput({ ...command, workflowId: 'superseded' }),
			'STALE_AUTHORITY',
		);
		await expectAuthorityError(
			authority.failUnavailableOutput({
				...command,
				expectedCurrentAttemptId: SECOND_ATTEMPT_ID,
			}),
			'STALE_AUTHORITY',
		);
		await authority.failUnavailableOutput(command);
		await authority.failUnavailableOutput(command);
		expect(
			await authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({
			lifecycle: 'failed',
			progress: 0,
			waitReason: null,
			safeFailureCode: 'TRACKING_PROVIDER_UNAVAILABLE',
		});
		expect(
			await database
				.prepare('SELECT current_attempt_id FROM tracking_segment WHERE id = ?')
				.bind(SEGMENT_ID)
				.first(),
		).toEqual({ current_attempt_id: ATTEMPT_ID });
		await expectAuthorityError(
			authority.activateAttempt(
				attemptCommand({
					attemptId: SECOND_ATTEMPT_ID,
					leaseId: SECOND_LEASE_ID,
					fence: 8,
					expectedCurrentAttemptId: ATTEMPT_ID,
				}),
			),
			'STALE_AUTHORITY',
		);
	});

	test('does not turn accepted output into an availability failure', async () => {
		const { authority, segment } = await createAttemptAuthority();
		await makeOutputReady(authority);
		await authority.acceptArtifact(
			await preparePromotion(authority, segment.specificationDigest),
		);
		await expectAuthorityError(
			authority.failUnavailableOutput({
				ownerId: OWNER_ID,
				analysisId: ANALYSIS_ID,
				runId: RUN_ID,
				workflowId: WORKFLOW_ID,
				segmentId: SEGMENT_ID,
				expectedCurrentAttemptId: ATTEMPT_ID,
				failedAt: Date.parse(LATER),
			}),
			'STALE_AUTHORITY',
		);
	});

	test('persists a safe wait under current segment authority and clears it on resume', async () => {
		const { authority } = await createAttemptAuthority();
		const command = {
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			runId: RUN_ID,
			workflowId: WORKFLOW_ID,
			segmentId: SEGMENT_ID,
			expectedCurrentAttemptId: ATTEMPT_ID,
		};
		await authority.setWaitReason({
			...command,
			waitReason: 'waiting-for-provider',
		});
		expect(
			await authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({
			lifecycle: 'queued',
			waitReason: 'waiting-for-provider',
		});
		await authority.setWaitReason({ ...command, waitReason: null });
		expect(
			await authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({ lifecycle: 'running', waitReason: null });
	});

	test('pins one canonical profile and makes run creation replay-safe', async () => {
		const { authority } = authorityFixture();
		const created = await authority.createRun(runCommand());
		expect(created).toMatchObject({
			id: RUN_ID,
			profileDigest: PROFILE_DIGEST,
			status: 'active',
			version: 1,
		});
		expect(await authority.createRun(runCommand())).toEqual(created);

		const changedProfile = inferenceProfileFixture();
		changedProfile.identityConfidenceThreshold = 0.4;
		await expectAuthorityError(
			authority.createRun(runCommand({ profile: changedProfile })),
			'CONFLICT',
		);
		const second = await authority.createRun(
			runCommand({
				runId: SECOND_RUN_ID,
				sequence: 2,
				workflowId: 'workflow-2',
				profile: changedProfile,
			}),
		);
		expect(second.profileDigest).not.toBe(PROFILE_DIGEST);
	});

	test('consumes complete prepared authority and keeps segment specifications immutable across replay', async () => {
		const value = authorityFixture();
		const { authority } = value;
		await authority.createRun(runCommand());
		await seedPreparedTrackView(value);
		const segment = await authority.createSegment(segmentCommand());
		expect(segment).toMatchObject({
			id: SEGMENT_ID,
			order: 0,
			profileDigest: PROFILE_DIGEST,
			specificationVersion: 'tracking-segment-spec.v1',
		});
		expect(segment.specificationDigest).toMatch(/^[0-9a-f]{64}$/);
		expect(await authority.createSegment(segmentCommand())).toEqual(segment);

		await expectAuthorityError(
			authority.createSegment(
				segmentCommand({ availabilityDeadlineAt: 2_000_000_001 }),
			),
			'CONFLICT',
		);
	});

	test('rejects segment seeds outside their prepared Race window or order', async () => {
		const value = authorityFixture();
		const { authority } = value;
		await authority.createRun(runCommand());
		await seedPreparedTrackView(value);
		await expectAuthorityError(
			authority.createSegment(
				segmentCommand({
					seed: {
						kind: 'initial',
						sourceId: null,
						value: {
							...submissionFixture().trackingRequest.subjectSeed,
							timestampMs: 400,
						},
					},
				}),
			),
			'CONFLICT',
		);
		await expectAuthorityError(
			authority.createSegment(segmentCommand({ order: 1 })),
			'CONFLICT',
		);
	});

	test('uses optimistic lease and fence witnesses for attempt replacement', async () => {
		const { authority } = await createAttemptAuthority();
		const activated = await authority.activateAttempt(attemptCommand());
		expect(activated.state).toBe('active');
		const processing = await authority.transitionAttempt({
			...attemptWitness(),
			expectedState: 'active',
			nextState: 'processing',
			progress: 25,
			safeFailureCode: null,
			updatedAt: LATER,
		});
		expect(
			await authority.transitionAttempt({
				...attemptWitness(),
				expectedState: 'active',
				nextState: 'processing',
				progress: 25,
				safeFailureCode: null,
				updatedAt: LATER,
			}),
		).toEqual(processing);

		const replacement = attemptCommand({
			attemptId: SECOND_ATTEMPT_ID,
			leaseId: SECOND_LEASE_ID,
			fence: 8,
			expectedCurrentAttemptId: ATTEMPT_ID,
			createdAt: LATER,
		});
		expect((await authority.activateAttempt(replacement)).state).toBe('active');
		expect(
			await authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({ lifecycle: 'running', progress: 0 });
		await expectAuthorityError(
			authority.transitionAttempt({
				...attemptWitness(),
				expectedState: 'processing',
				nextState: 'output-ready',
				progress: 90,
				safeFailureCode: null,
				updatedAt: LATER,
			}),
			'STALE_AUTHORITY',
		);
		await expectAuthorityError(
			authority.activateAttempt(
				attemptCommand({
					attemptId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
					leaseId: '12121212-1212-4212-8212-121212121212',
					fence: 8,
					expectedCurrentAttemptId: ATTEMPT_ID,
				}),
			),
			'STALE_AUTHORITY',
		);
	});

	test('retires an attempt atomically while preserving its historical record', async () => {
		const value = await createAttemptAuthority();
		await makeOutputReady(value.authority);

		await value.authority.retireAttempt({
			...attemptWitness(),
			nextState: 'replaced',
			updatedAt: LATER,
		});
		await expect(
			value.authority.retireAttempt({
				...attemptWitness(),
				nextState: 'replaced',
				updatedAt: LATER,
			}),
		).resolves.toBeUndefined();

		expect(
			await value.authority.workflowContext({
				ownerId: OWNER_ID,
				analysisId: ANALYSIS_ID,
				runId: RUN_ID,
				workflowId: WORKFLOW_ID,
				segmentId: SEGMENT_ID,
			}),
		).toMatchObject({ attempt: null });
		const historicalAttempt = await value.database
			.prepare('SELECT id, state FROM tracking_execution_attempt WHERE id = ?1')
			.bind(ATTEMPT_ID)
			.first();
		const segment = await value.database
			.prepare(
				'SELECT id, current_attempt_id, authority_lease_id, authority_fence FROM tracking_segment WHERE id = ?1',
			)
			.bind(SEGMENT_ID)
			.first();
		expect(historicalAttempt).toMatchObject({
			id: ATTEMPT_ID,
			state: 'replaced',
		});
		expect(segment).toMatchObject({
			id: SEGMENT_ID,
			current_attempt_id: null,
			authority_lease_id: null,
			authority_fence: null,
		});
		await expectAuthorityError(
			value.authority.retireAttempt({
				...attemptWitness(),
				nextState: 'expired',
				updatedAt: LATER,
			}),
			'STALE_AUTHORITY',
		);
	});

	test('retires failed attempts without erasing failure history or accepting stale witnesses', async () => {
		const value = await createAttemptAuthority();
		const database = drizzle(value.database);
		await value.authority.transitionAttempt({
			...attemptWitness(),
			expectedState: 'active',
			nextState: 'failed',
			progress: 23,
			safeFailureCode: 'TRACKING_PROVIDER_FAILED',
			updatedAt: LATER,
		});
		const command = {
			...attemptWitness(),
			nextState: 'replaced' as const,
			updatedAt: LATER,
		};
		const readAttempt = () =>
			database
				.select()
				.from(trackingExecutionAttempt)
				.where(eq(trackingExecutionAttempt.id, ATTEMPT_ID))
				.get();
		const readSegment = () =>
			database
				.select()
				.from(trackingSegment)
				.where(eq(trackingSegment.id, SEGMENT_ID))
				.get();
		const failed = await readAttempt();
		if (!failed) throw new Error('Expected retained failed attempt');
		for (const witness of [{ leaseId: SECOND_LEASE_ID }, { fence: 8 }]) {
			await expectAuthorityError(
				value.authority.retireAttempt({ ...command, ...witness }),
				'CONFLICT',
			);
		}
		expect(await readAttempt()).toEqual(failed);
		expect(await readSegment()).toMatchObject({
			currentAttemptId: ATTEMPT_ID,
			authorityLeaseId: LEASE_ID,
			authorityFence: 7,
		});
		await value.authority.retireAttempt(command);
		const retired = await readAttempt();
		expect(retired).toEqual({ ...failed, version: failed.version + 1 });
		expect(await readSegment()).toMatchObject({
			currentAttemptId: null,
			authorityLeaseId: null,
			authorityFence: null,
		});
		await value.authority.retireAttempt(command);
		expect(await readAttempt()).toEqual(retired);
		for (const witness of [{ leaseId: SECOND_LEASE_ID }, { fence: 8 }]) {
			await expectAuthorityError(
				value.authority.retireAttempt({ ...command, ...witness }),
				'CONFLICT',
			);
		}
		await value.authority.activateAttempt(
			attemptCommand({
				attemptId: SECOND_ATTEMPT_ID,
				leaseId: SECOND_LEASE_ID,
				fence: 8,
			}),
		);
		await expectAuthorityError(
			value.authority.retireAttempt(command),
			'STALE_AUTHORITY',
		);
		expect(await readSegment()).toMatchObject({
			currentAttemptId: SECOND_ATTEMPT_ID,
			authorityLeaseId: SECOND_LEASE_ID,
			authorityFence: 8,
		});
		expect(await readAttempt()).toEqual(retired);
	});

	test('rejects retirement when the segment authority update loses its fence', async () => {
		const value = await createAttemptAuthority();
		await value.database
			.prepare(
				"UPDATE tracking_segment SET outcome = 'tracking-gap', accepted_artifact_id = 'artifact', gap_json = '{}' WHERE id = ?1",
			)
			.bind(SEGMENT_ID)
			.run();
		await expectAuthorityError(
			value.authority.retireAttempt({
				...attemptWitness(),
				nextState: 'expired',
				updatedAt: LATER,
			}),
			'STALE_AUTHORITY',
		);
	});

	test.each(['cancelled', 'expired', 'replaced'] as const)(
		'prevents a %s attempt from mutating authority',
		async (terminalState) => {
			const { authority } = await createAttemptAuthority();
			await authority.transitionAttempt({
				...attemptWitness(),
				expectedState: 'active',
				nextState: terminalState,
				progress: 1,
				safeFailureCode: null,
				updatedAt: LATER,
			});
			await expectAuthorityError(
				authority.recordTransferRequest({
					...attemptWitness(),
					transferRequestId: TRANSFER_ID,
					role: 'prepared-media',
					method: 'GET',
					objectScope: 'prepared-input',
					createdAt: NOW,
				}),
				'STALE_AUTHORITY',
			);
		},
	);

	test('persists stable transfer scope without accepting bearer capabilities', async () => {
		const { authority } = await createAttemptAuthority();
		const command = {
			...attemptWitness(),
			transferRequestId: TRANSFER_ID,
			role: 'prepared-media' as const,
			method: 'GET' as const,
			objectScope: 'prepared-input',
			createdAt: NOW,
		};
		const request = await authority.recordTransferRequest(command);
		expect(await authority.recordTransferRequest(command)).toEqual(request);
		await expectAuthorityError(
			authority.recordTransferRequest({
				...command,
				objectScope: 'different-input',
			}),
			'CONFLICT',
		);
		await expect(
			authority.recordTransferRequest({
				...command,
				transferRequestId: OTHER_TRANSFER_ID,
				role: 'observation-artifact',
				method: 'GET',
			}),
		).rejects.toThrow();
		const unsafeCommand = {
			...command,
			url: 'https://r2.example/object?signature=secret',
		};
		await expect(
			authority.recordTransferRequest(unsafeCommand),
		).rejects.toThrow();
		for (const unsafeScope of [
			'https://r2.example/object?signature=secret',
			'bad\\scope',
			'www.example',
		])
			await expect(
				authority.recordTransferRequest({
					...command,
					objectScope: unsafeScope,
				}),
			).rejects.toThrow();

		const granted = await authority.transitionTransferRequest({
			...attemptWitness(),
			transferRequestId: TRANSFER_ID,
			expectedState: 'required',
			nextState: 'granted',
			updatedAt: LATER,
		});
		expect(
			await authority.transitionTransferRequest({
				...attemptWitness(),
				transferRequestId: TRANSFER_ID,
				expectedState: 'required',
				nextState: 'granted',
				updatedAt: LATER,
			}),
		).toEqual(granted);
		expect(
			(
				await authority.transitionTransferRequest({
					...attemptWitness(),
					transferRequestId: TRANSFER_ID,
					expectedState: 'granted',
					nextState: 'completed',
					updatedAt: LATER,
				})
			).state,
		).toBe('completed');
	});

	test('resolves and authorizes exact prepared objects with replay-safe renewal', async () => {
		const { authority, segment } = await createAttemptAuthority();
		const command = transferGrantCommand(segment.specificationDigest);
		expect(await authority.prepareTransferGrant(command)).toEqual({
			objectKey: `prepared/${PREPARED_ID}/track-view.mp4`,
			contentType: 'video/mp4',
			role: 'prepared-media',
			method: 'GET',
		});
		const authorized = await authority.authorizeTransferGrant(command);
		expect(
			await authority.authorizeTransferGrant({
				...command,
				requestedAt: LATER,
			}),
		).toEqual(authorized);

		await expectAuthorityError(
			authority.prepareTransferGrant({
				...command,
				profileDigest: 'f'.repeat(64),
			}),
			'STALE_AUTHORITY',
		);
		await expectAuthorityError(
			authority.prepareTransferGrant({
				...command,
				specificationDigest: 'e'.repeat(64),
			}),
			'STALE_AUTHORITY',
		);
		await expectAuthorityError(
			authority.prepareTransferGrant({
				...command,
				ownerId: 'other-owner',
			}),
			'NOT_FOUND',
		);
	});

	test('issues only output-ready PUT scope and fences completed transfer replay', async () => {
		const { authority, segment } = await createAttemptAuthority();
		const outputCommand = transferGrantCommand(segment.specificationDigest, {
			role: 'observation-artifact',
			method: 'PUT',
		});
		await expectAuthorityError(
			authority.prepareTransferGrant(outputCommand),
			'INVALID_TRANSITION',
		);
		await makeOutputReady(authority);
		expect(await authority.authorizeTransferGrant(outputCommand)).toEqual({
			objectKey: `tracking-staging/${ATTEMPT_ID}/${TRANSFER_ID}/subject-observations.json.gz`,
			contentType: 'application/octet-stream',
			role: 'observation-artifact',
			method: 'PUT',
		});
		await authority.transitionTransferRequest({
			...attemptWitness(),
			transferRequestId: TRANSFER_ID,
			expectedState: 'granted',
			nextState: 'completed',
			updatedAt: LATER,
		});
		await expectAuthorityError(
			authority.authorizeTransferGrant({
				...outputCommand,
				requestedAt: LATER,
			}),
			'INVALID_TRANSITION',
		);
	});

	test('rejects transfer identity replay across exact roles and methods', async () => {
		const { authority, segment } = await createAttemptAuthority();
		const command = transferGrantCommand(segment.specificationDigest);
		await authority.prepareTransferGrant(command);
		await authority.transitionAttempt({
			...attemptWitness(),
			expectedState: 'active',
			nextState: 'transferring',
			progress: 1,
			safeFailureCode: null,
			updatedAt: LATER,
		});
		await expectAuthorityError(
			authority.prepareTransferGrant({
				...command,
				role: 'frame-manifest',
			}),
			'CONFLICT',
		);
		await expect(
			authority.prepareTransferGrant({
				...command,
				method: 'PUT',
			}),
		).rejects.toThrow();
	});

	test('accepts immutable evidence once and exposes only sanitized provenance', async () => {
		const { authority, segment } = await createAttemptAuthority();
		await makeOutputReady(authority);
		const command = await preparePromotion(
			authority,
			segment.specificationDigest,
		);
		const accepted = await authority.acceptArtifact(command);
		expect(await authority.acceptArtifact(command)).toEqual(accepted);
		const provenance = await authority.publicProvenance(
			OWNER_ID,
			ANALYSIS_ID,
			RUN_ID,
		);
		expect(provenance).toEqual({
			runId: RUN_ID,
			profileDigest: PROFILE_DIGEST,
			segments: [
				{
					segmentId: SEGMENT_ID,
					order: 0,
					outcome: 'completed',
					gap: null,
					artifact: {
						artifactId: ARTIFACT_ID,
						digest: 'a'.repeat(64),
						contractDigest: 'b'.repeat(64),
						byteCount: 20,
					},
				},
			],
		});
		const publicJson = JSON.stringify(provenance);
		for (const forbidden of [
			'attempt',
			'lease',
			'fence',
			'transfer',
			'objectKey',
			'hostname',
			'machine',
		])
			expect(publicJson).not.toContain(forbidden);
		await expectAuthorityError(
			authority.publicProvenance('owner-2', ANALYSIS_ID, RUN_ID),
			'NOT_FOUND',
		);
		await expectAuthorityError(
			authority.acceptArtifact(
				artifactCommand({ artifactId: OTHER_TRANSFER_ID }),
			),
			'CONFLICT',
		);
	});

	test('publishes an accepted Tracking gap without internal authority', async () => {
		const { authority, segment } = await createAttemptAuthority();
		await makeOutputReady(authority);
		const gap = {
			startTimestampMs: 250,
			reason: 'ambiguous-identity' as const,
		};
		await authority.acceptArtifact(
			await preparePromotion(authority, segment.specificationDigest, {
				outcome: 'tracking-gap',
				gap,
				firstTimestampMs: null,
				lastTimestampMs: null,
			}),
		);
		const provenance = await authority.publicProvenance(
			OWNER_ID,
			ANALYSIS_ID,
			RUN_ID,
		);
		expect(provenance.segments[0]?.gap).toEqual(gap);
		expect(
			await authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({
			lifecycle: 'awaiting-reidentification',
			progress: 49,
		});
	});

	test.each([
		{ timestampMs: 100, progress: 0 },
		{ timestampMs: 101, progress: 0 },
		{ timestampMs: 250, progress: 49 },
		{ timestampMs: 399, progress: 98 },
	])(
		'projects an accepted gap at $timestampMs ms as $progress percent',
		async ({ timestampMs, progress }) => {
			const { authority, segment } = await createAttemptAuthority();
			await makeOutputReady(authority);
			expect(
				await authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
			).toMatchObject({ lifecycle: 'running', progress: 0 });
			const command = await preparePromotion(
				authority,
				segment.specificationDigest,
				{
					outcome: 'tracking-gap',
					gap: { startTimestampMs: timestampMs, reason: 'ambiguous-identity' },
					firstTimestampMs: null,
					lastTimestampMs: null,
				},
			);
			expect(
				await authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
			).toMatchObject({ lifecycle: 'running', progress: 0 });
			await authority.acceptArtifact(command);
			expect(
				await authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
			).toMatchObject({ lifecycle: 'awaiting-reidentification', progress });
		},
	);

	test('reserves 100 percent for authoritative completion after accepting the full race', async () => {
		const { authority, segment, database } = await createAttemptAuthority();
		await makeOutputReady(authority);
		await authority.acceptArtifact(
			await preparePromotion(authority, segment.specificationDigest),
		);
		expect(
			await authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({ lifecycle: 'running', progress: 99 });
		await drizzle(database)
			.update(trackingRun)
			.set({ status: 'completed', completedAt: LATER, version: 2 })
			.where(eq(trackingRun.id, RUN_ID));
		expect(
			await authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({ lifecycle: 'completed', progress: 100 });
	});

	test('requires a saved outcome to credit an accepted artifact with progress', async () => {
		const { authority, segment, database } = await createAttemptAuthority();
		await makeOutputReady(authority);
		await authority.acceptArtifact(
			await preparePromotion(authority, segment.specificationDigest),
		);
		await drizzle(database)
			.update(trackingSegment)
			.set({ outcome: null })
			.where(eq(trackingSegment.id, SEGMENT_ID));
		expect(
			await authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({ lifecycle: 'running', progress: 0 });
	});

	test('loads only the current prepared manifest and rejects missing authority', async () => {
		const { authority, database } = await createAttemptAuthority();
		const identity = {
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			runId: RUN_ID,
			workflowId: WORKFLOW_ID,
			segmentId: SEGMENT_ID,
		};
		const store = { read: vi.fn(async () => null) };
		await expect(
			authority.reidentificationFrames(identity, store),
		).rejects.toThrow('unavailable');
		expect(store.read).toHaveBeenCalledWith(
			`prepared/${PREPARED_ID}/frame-manifest.json.gz`,
			15,
		);
		await database.exec(
			"DROP TRIGGER prepared_tracking_object_immutable_delete; DELETE FROM prepared_tracking_object WHERE role = 'frame-manifest'",
		);
		await expect(
			authority.reidentificationFrames(identity, store),
		).rejects.toMatchObject({ code: 'NOT_FOUND' });
	});

	test('resumes only accepted owner-scoped gaps once and preserves immutable evidence', async () => {
		const { authority, segment } = await createAttemptAuthority();
		const manifestStore = { read: vi.fn() };
		vi.spyOn(authority, 'reidentificationFrames').mockResolvedValue([
			{ frameIndex: 3, timestampMs: 300 },
		]);
		const identity = {
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			runId: RUN_ID,
			workflowId: WORKFLOW_ID,
			segmentId: SEGMENT_ID,
		};
		const seed = {
			...submissionFixture().trackingRequest.subjectSeed,
			timestampMs: 300,
			frameIndex: 3,
		};
		await expect(authority.nextSegment(identity)).rejects.toMatchObject({
			code: 'CONFLICT',
		});
		await expect(
			authority.reidentify(
				identity,
				SECOND_SEGMENT_ID,
				'a'.repeat(64),
				seed,
				manifestStore,
			),
		).rejects.toMatchObject({ code: 'CONFLICT' });
		await makeOutputReady(authority);
		await authority.acceptArtifact(
			await preparePromotion(authority, segment.specificationDigest, {
				outcome: 'tracking-gap',
				gap: { startTimestampMs: 250, reason: 'ambiguous-identity' },
				firstTimestampMs: null,
				lastTimestampMs: null,
			}),
		);
		expect(await authority.nextSegment(identity)).toBeNull();
		await expect(
			authority.reidentify(
				{ ...identity, ownerId: 'other' },
				SECOND_SEGMENT_ID,
				'a'.repeat(64),
				seed,
				manifestStore,
			),
		).rejects.toMatchObject({ code: 'NOT_FOUND' });
		await expect(
			authority.reidentify(
				identity,
				SECOND_SEGMENT_ID,
				'f'.repeat(64),
				seed,
				manifestStore,
			),
		).rejects.toMatchObject({ code: 'CONFLICT' });
		await expect(
			authority.reidentify(
				identity,
				SECOND_SEGMENT_ID,
				'a'.repeat(64),
				{
					...seed,
					timestampMs: 250,
				},
				manifestStore,
			),
		).rejects.toMatchObject({ code: 'CONFLICT' });
		await expect(
			authority.reidentify(
				identity,
				SECOND_SEGMENT_ID,
				'a'.repeat(64),
				{
					...seed,
					frameIndex: 0,
				},
				manifestStore,
			),
		).rejects.toMatchObject({ code: 'CONFLICT' });
		await expect(
			authority.reidentify(
				identity,
				SECOND_SEGMENT_ID,
				'a'.repeat(64),
				{ ...seed, timestampMs: 301 },
				manifestStore,
			),
		).rejects.toThrow('Subject frame must match');
		expect(await authority.nextSegment(identity)).toBeNull();
		let now = Date.now();
		vi.spyOn(Date, 'now').mockImplementation(() => now++);
		const [next, concurrent] = await Promise.all([
			authority.reidentify(
				identity,
				SECOND_SEGMENT_ID,
				'a'.repeat(64),
				seed,
				manifestStore,
			),
			authority.reidentify(
				identity,
				SECOND_SEGMENT_ID,
				'a'.repeat(64),
				seed,
				manifestStore,
			),
		]);
		expect(concurrent).toEqual(next);
		expect(next).toMatchObject({
			segmentId: SECOND_SEGMENT_ID,
			seed,
			attempt: null,
			acceptedArtifactId: null,
		});
		expect(
			await authority.reidentify(
				identity,
				SECOND_SEGMENT_ID,
				'a'.repeat(64),
				seed,
				manifestStore,
			),
		).toEqual(next);
		expect(await authority.nextSegment(identity)).toEqual(next);
		await expect(
			authority.reidentify(
				identity,
				REIDENTIFICATION_ID,
				'a'.repeat(64),
				seed,
				manifestStore,
			),
		).rejects.toMatchObject({ code: 'CONFLICT' });
		await expect(
			authority.reidentify(
				identity,
				SECOND_SEGMENT_ID,
				'a'.repeat(64),
				{
					...seed,
					timestampMs: 400,
				},
				manifestStore,
			),
		).rejects.toMatchObject({ code: 'CONFLICT' });
		expect(
			await authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({ lifecycle: 'running' });
		const provenance = await authority.publicProvenance(
			OWNER_ID,
			ANALYSIS_ID,
			RUN_ID,
		);
		expect(provenance.segments).toHaveLength(2);
		expect(provenance.segments[0]?.gap?.startTimestampMs).toBe(250);
		await authority.fenceRun({
			ownerId: OWNER_ID,
			runId: RUN_ID,
			expectedVersion: 1,
			status: 'cancelled',
			completedAt: LATER,
		});
		await expect(authority.nextSegment(identity)).rejects.toMatchObject({
			code: 'STALE_AUTHORITY',
		});
	});

	test('requires one granted output transfer before publication', async () => {
		const { authority, segment } = await createAttemptAuthority();
		await makeOutputReady(authority);
		const command = transferGrantCommand(segment.specificationDigest, {
			role: 'observation-artifact',
			method: 'PUT',
		});
		const publicationCommand = {
			ownerId: command.ownerId,
			runId: command.runId,
			segmentId: command.segmentId,
			attemptId: command.attemptId,
			leaseId: command.leaseId,
			fence: command.fence,
			profileDigest: command.profileDigest,
			specificationDigest: command.specificationDigest,
			transferRequestId: command.transferRequestId,
		};
		await expectAuthorityError(
			authority.prepareArtifactPublication(publicationCommand),
			'NOT_FOUND',
		);
		await authority.prepareTransferGrant(command);
		await expectAuthorityError(
			authority.prepareArtifactPublication(publicationCommand),
			'INVALID_TRANSITION',
		);
		await authority.transitionTransferRequest({
			...attemptWitness(),
			transferRequestId: TRANSFER_ID,
			expectedState: 'required',
			nextState: 'granted',
			updatedAt: LATER,
		});
		expect(
			await authority.prepareArtifactPublication(publicationCommand),
		).toMatchObject({
			prepared: { preparedMediaId: PREPARED_ID },
			profile: { provider: 'local-sam31' },
			seed: submissionFixture().trackingRequest.subjectSeed,
		});
	});

	test('claims and terminally records only unreferenced promotion cleanup', async () => {
		const { authority, segment } = await createAttemptAuthority();
		await makeOutputReady(authority);
		const artifact = artifactCommand({
			specificationDigest: segment.specificationDigest,
		});
		await authority.authorizeTransferGrant(
			transferGrantCommand(segment.specificationDigest, {
				role: 'observation-artifact',
				method: 'PUT',
			}),
		);
		const promotionCommand = {
			...attemptWitness(),
			profileDigest: PROFILE_DIGEST,
			specificationDigest: segment.specificationDigest,
			transferRequestId: TRANSFER_ID,
			artifactId: artifact.artifactId,
			stagingObjectKey: `tracking-staging/${ATTEMPT_ID}/${TRANSFER_ID}/subject-observations.json.gz`,
			acceptedObjectKey: artifact.acceptedObjectKey,
			checksumSha256: artifact.checksumSha256,
			contractDigest: artifact.contractDigest,
			byteCount: artifact.byteCount,
			deleteAfter: LATER,
			createdAt: NOW,
		};
		const pending = await authority.recordArtifactPromotion(promotionCommand);
		await expectAuthorityError(
			authority.markArtifactPromotionReady({
				...attemptWitness(),
				artifactId: artifact.artifactId,
				expectedVersion: 2,
				updatedAt: LATER,
			}),
			'STALE_AUTHORITY',
		);
		const promoted = await authority.markArtifactPromotionReady({
			...attemptWitness(),
			artifactId: artifact.artifactId,
			expectedVersion: pending.version,
			updatedAt: LATER,
		});
		expect(
			await authority.markArtifactPromotionReady({
				...attemptWitness(),
				artifactId: artifact.artifactId,
				expectedVersion: promoted.version,
				updatedAt: LATER,
			}),
		).toEqual(promoted);
		await expectAuthorityError(
			authority.markArtifactPromotionReady({
				...attemptWitness(),
				artifactId: SECOND_ATTEMPT_ID,
				expectedVersion: 1,
				updatedAt: LATER,
			}),
			'NOT_FOUND',
		);
		await expectAuthorityError(
			authority.recordArtifactPromotion({
				...promotionCommand,
				checksumSha256: 'f'.repeat(64),
			}),
			'CONFLICT',
		);
		await expect(
			authority.cleanupPromotionCandidates('invalid'),
		).rejects.toThrow(RangeError);
		await expect(
			authority.cleanupPromotionCandidates(LATER, 0),
		).rejects.toThrow(RangeError);
		const [claimed] = await authority.cleanupPromotionCandidates(LATER);
		if (!claimed) throw new Error('Expected one cleanup claim');
		expect(claimed).toMatchObject({ state: 'deleting', version: 3 });
		expect(await authority.cleanupPromotionCandidates(LATER)).toEqual([
			claimed,
		]);
		await expectAuthorityError(
			authority.recordArtifactPromotion(promotionCommand),
			'STALE_AUTHORITY',
		);
		const deleted = await authority.markArtifactPromotionDeleted({
			artifactId: artifact.artifactId,
			expectedVersion: claimed.version,
			deletedAt: LATER,
		});
		expect(deleted.state).toBe('deleted');
		expect(
			await authority.markArtifactPromotionDeleted({
				artifactId: artifact.artifactId,
				expectedVersion: claimed.version,
				deletedAt: LATER,
			}),
		).toEqual(deleted);
		for (const offset of [-1, 1]) {
			expect(
				await authority.markArtifactPromotionDeleted({
					artifactId: artifact.artifactId,
					expectedVersion: claimed.version,
					deletedAt: new Date(Date.parse(LATER) + offset).toISOString(),
				}),
			).toEqual(deleted);
		}
		const recheckAt = new Date(
			Date.parse(LATER) + 24 * 60 * 60 * 1000,
		).toISOString();
		const [reclaimed] = await authority.cleanupPromotionCandidates(recheckAt);
		if (!reclaimed) throw new Error('Expected a tombstone recheck claim');
		const staleCompletion = {
			artifactId: artifact.artifactId,
			expectedVersion: claimed.version,
			deletedAt: recheckAt,
		};
		await expectAuthorityError(
			authority.markArtifactPromotionDeleted(staleCompletion),
			'STALE_AUTHORITY',
		);
		await authority.markArtifactPromotionDeleted({
			...staleCompletion,
			expectedVersion: reclaimed.version,
		});
		await expectAuthorityError(
			authority.markArtifactPromotionDeleted(staleCompletion),
			'STALE_AUTHORITY',
		);
		await expectAuthorityError(
			authority.markArtifactPromotionDeleted({
				artifactId: artifact.artifactId,
				expectedVersion: 99,
				deletedAt: LATER,
			}),
			'STALE_AUTHORITY',
		);
		await expectAuthorityError(
			authority.recordArtifactPromotion(promotionCommand),
			'STALE_AUTHORITY',
		);
		await expectAuthorityError(
			authority.acceptedArtifactFor(OWNER_ID, RUN_ID, SECOND_SEGMENT_ID),
			'NOT_FOUND',
		);
	});

	test('fails closed for missing ownership, parents, and invalid transitions', async () => {
		const value = authorityFixture();
		const { authority } = value;
		await authority.createRun(runCommand());
		await expectAuthorityError(
			authority.fenceRun({
				ownerId: 'different-owner',
				runId: RUN_ID,
				expectedVersion: 1,
				status: 'cancelled',
				completedAt: LATER,
			}),
			'NOT_FOUND',
		);
		await expectAuthorityError(
			authority.createSegment(segmentCommand()),
			'NOT_FOUND',
		);
		expect(
			await authority.publicProvenance(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toEqual({
			runId: RUN_ID,
			profileDigest: PROFILE_DIGEST,
			segments: [],
		});
		await seedPreparedTrackView(value);
		await expectAuthorityError(
			authority.activateAttempt(
				attemptCommand({ segmentId: SECOND_SEGMENT_ID }),
			),
			'NOT_FOUND',
		);
		await expectAuthorityError(
			authority.acceptArtifact(
				artifactCommand({ segmentId: SECOND_SEGMENT_ID }),
			),
			'NOT_FOUND',
		);
		await authority.createSegment(segmentCommand());
		expect(
			(await authority.publicProvenance(OWNER_ID, ANALYSIS_ID, RUN_ID))
				.segments[0]?.artifact,
		).toBeNull();
		await expectAuthorityError(
			authority.recordTransferRequest({
				...attemptWitness(),
				transferRequestId: TRANSFER_ID,
				role: 'prepared-media',
				method: 'GET',
				objectScope: 'prepared-input',
				createdAt: NOW,
			}),
			'NOT_FOUND',
		);
		await authority.activateAttempt(attemptCommand());
		await expectAuthorityError(
			authority.transitionAttempt({
				...attemptWitness(),
				expectedState: 'active',
				nextState: 'completed',
				progress: 1,
				safeFailureCode: null,
				updatedAt: LATER,
			}),
			'INVALID_TRANSITION',
		);
		await expectAuthorityError(
			authority.transitionAttempt({
				...attemptWitness(),
				leaseId: SECOND_LEASE_ID,
				expectedState: 'active',
				nextState: 'processing',
				progress: 1,
				safeFailureCode: null,
				updatedAt: LATER,
			}),
			'CONFLICT',
		);
		await expectAuthorityError(
			authority.acceptArtifact(artifactCommand()),
			'INVALID_TRANSITION',
		);
		await expectAuthorityError(
			authority.transitionTransferRequest({
				...attemptWitness(),
				transferRequestId: TRANSFER_ID,
				expectedState: 'required',
				nextState: 'granted',
				updatedAt: LATER,
			}),
			'NOT_FOUND',
		);
		await authority.recordTransferRequest({
			...attemptWitness(),
			transferRequestId: TRANSFER_ID,
			role: 'prepared-media',
			method: 'GET',
			objectScope: 'prepared-input',
			createdAt: NOW,
		});
		await expectAuthorityError(
			authority.transitionTransferRequest({
				...attemptWitness(),
				transferRequestId: TRANSFER_ID,
				expectedState: 'required',
				nextState: 'completed',
				updatedAt: LATER,
			}),
			'INVALID_TRANSITION',
		);
	});

	test('rejects profile collisions, cross-owner run IDs, and proposed attempts', async () => {
		const collision = authorityFixture();
		await collision.database
			.prepare(
				`INSERT INTO inference_profile (
					profile_digest,
					contract_version,
					canonicalization_version,
					configuration_json,
					created_at
				) VALUES (?, ?, ?, ?, ?)`,
			)
			.bind(
				PROFILE_DIGEST,
				'inference-profile.v1',
				'inference-profile-c14n.v1',
				'{}',
				NOW,
			)
			.run();
		await expectAuthorityError(
			collision.authority.createRun(runCommand()),
			'CONFLICT',
		);
		fixture?.close();
		fixture = undefined;

		const { authority, database } = await createSegmentAuthority();
		await expectAuthorityError(
			authority.createRun(
				runCommand({
					ownerId: 'different-owner',
					analysisId: 'different-analysis',
				}),
			),
			'NOT_FOUND',
		);
		const segment = await authority.createSegment(segmentCommand());
		await database
			.prepare(
				`INSERT INTO tracking_execution_attempt (
					id,
					segment_id,
					profile_digest,
					specification_digest,
					lease_id,
					fence,
					state,
					progress,
					version,
					created_at,
					updated_at
				) VALUES (?, ?, ?, ?, ?, ?, 'proposed', 0, 1, ?, ?)`,
			)
			.bind(
				ATTEMPT_ID,
				SEGMENT_ID,
				PROFILE_DIGEST,
				segment.specificationDigest,
				LEASE_ID,
				7,
				NOW,
				NOW,
			)
			.run();
		await expectAuthorityError(
			authority.activateAttempt(attemptCommand()),
			'STALE_AUTHORITY',
		);
	});

	test('rejects incomplete or reversed artifact timestamp bounds', async () => {
		const { authority } = await createAttemptAuthority();
		await makeOutputReady(authority);
		await expect(
			authority.acceptArtifact(
				artifactCommand({ firstTimestampMs: null, lastTimestampMs: 300 }),
			),
		).rejects.toThrow();
		await expect(
			authority.acceptArtifact(
				artifactCommand({ firstTimestampMs: 300, lastTimestampMs: 100 }),
			),
		).rejects.toThrow();
	});

	test('fences every late mutation after cancellation and replays the fence', async () => {
		const { authority } = await createAttemptAuthority();
		expect(
			await authority.cancellationTargets(OWNER_ID, ANALYSIS_ID, WORKFLOW_ID),
		).toEqual([]);
		const fenced = await authority.fenceRun({
			ownerId: OWNER_ID,
			runId: RUN_ID,
			expectedVersion: 1,
			status: 'cancelled',
			completedAt: LATER,
		});
		expect(
			await authority.cancellationTargets(
				'other-owner',
				ANALYSIS_ID,
				WORKFLOW_ID,
			),
		).toEqual([]);
		expect(
			await authority.cancellationTargets(
				OWNER_ID,
				ANALYSIS_ID,
				'other-workflow',
			),
		).toEqual([]);
		expect(
			await authority.cancellationTargets(OWNER_ID, ANALYSIS_ID, WORKFLOW_ID),
		).toMatchObject([
			{
				segmentId: SEGMENT_ID,
				cancelledAt: LATER,
				identity: {
					runId: RUN_ID,
					attemptId: ATTEMPT_ID,
					leaseId: LEASE_ID,
					fencingToken: 7,
				},
			},
		]);
		expect(
			await authority.fenceRun({
				ownerId: OWNER_ID,
				runId: RUN_ID,
				expectedVersion: 1,
				status: 'cancelled',
				completedAt: LATER,
			}),
		).toEqual(fenced);
		await expectAuthorityError(
			authority.transitionAttempt({
				...attemptWitness(),
				expectedState: 'active',
				nextState: 'processing',
				progress: 10,
				safeFailureCode: null,
				updatedAt: LATER,
			}),
			'STALE_AUTHORITY',
		);
		await expectAuthorityError(
			authority.fenceRun({
				ownerId: OWNER_ID,
				runId: RUN_ID,
				expectedVersion: 1,
				status: 'replaced',
				completedAt: LATER,
			}),
			'STALE_AUTHORITY',
		);
	});

	test.each(['replaced', 'failed'] as const)(
		'retry cleanup includes %s runs from older workflows within the same analysis',
		async (status) => {
			const { authority } = await createAttemptAuthority();
			await authority.fenceRun({
				ownerId: OWNER_ID,
				runId: RUN_ID,
				expectedVersion: 1,
				status,
				completedAt: LATER,
			});
			expect(
				await authority.cancellationTargets(
					'other',
					ANALYSIS_ID,
					'new-workflow',
				),
			).toEqual([]);
			expect(
				await authority.cancellationTargets(OWNER_ID, 'other', 'new-workflow'),
			).toEqual([]);
			expect(
				await authority.cancellationTargets(
					OWNER_ID,
					ANALYSIS_ID,
					'new-workflow',
				),
			).toMatchObject([
				{
					segmentId: SEGMENT_ID,
					cancelledAt: LATER,
					identity: { runId: RUN_ID, attemptId: ATTEMPT_ID },
				},
			]);
		},
	);

	test.each(['cancelled', 'replaced', 'failed'] as const)(
		'%s cleanup snapshots queued segments and preserves accepted evidence',
		async (status) => {
			const { authority, segment } = await createAttemptAuthority();
			await makeOutputReady(authority);
			await authority.acceptArtifact(
				await preparePromotion(authority, segment.specificationDigest),
			);
			await authority.createSegment(
				segmentCommand({
					segmentId: SECOND_SEGMENT_ID,
					order: 1,
					seed: {
						kind: 'reidentification',
						sourceId: REIDENTIFICATION_ID,
						value: submissionFixture().trackingRequest.subjectSeed,
					},
				}),
			);
			await authority.fenceRun({
				ownerId: OWNER_ID,
				runId: RUN_ID,
				expectedVersion: 1,
				status,
				completedAt: LATER,
			});
			expect(
				await authority.cancellationTargets(OWNER_ID, ANALYSIS_ID, WORKFLOW_ID),
			).toEqual([
				{ segmentId: SECOND_SEGMENT_ID, identity: null, cancelledAt: LATER },
			]);
		},
	);

	test('enforces immutable database records below the gateway', async () => {
		const { authority, database, segment } = await createAttemptAuthority();
		await makeOutputReady(authority);
		await authority.acceptArtifact(
			await preparePromotion(authority, segment.specificationDigest),
		);
		for (const statement of [
			"UPDATE inference_profile SET contract_version = 'other'",
			"UPDATE tracking_run SET analysis_id = 'other'",
			"UPDATE prepared_tracking_media SET source_checksum = 'other'",
			"UPDATE tracking_segment SET seed_json = '{}'",
			"UPDATE tracking_execution_attempt SET lease_id = 'other'",
			"UPDATE tracking_transfer_request SET object_scope = 'other'",
			"UPDATE tracking_artifact_promotion SET accepted_object_key = 'other'",
			"UPDATE subject_observation_artifact SET accepted_object_key = 'other'",
			'DELETE FROM tracking_artifact_promotion',
			'DELETE FROM subject_observation_artifact',
		])
			await expect(database.prepare(statement).run()).rejects.toThrow(
				/immutable/,
			);
	});

	test('creates a Re-identification segment under the same run', async () => {
		const value = authorityFixture();
		const { authority } = value;
		await authority.createRun(runCommand());
		await seedPreparedTrackView(value);
		await authority.createSegment(segmentCommand());
		const segment = await authority.createSegment(
			segmentCommand({
				segmentId: SECOND_SEGMENT_ID,
				order: 1,
				seed: {
					kind: 'reidentification',
					sourceId: REIDENTIFICATION_ID,
					value: {
						...submissionFixture().trackingRequest.subjectSeed,
						timestampMs: 200,
						frameIndex: 2,
					},
				},
			}),
		);
		expect(segment).toMatchObject({
			order: 1,
			seedKind: 'reidentification',
			seedSourceId: REIDENTIFICATION_ID,
			profileDigest: PROFILE_DIGEST,
		});
	});

	test('creates and reloads only the Workflow-owned initial segment', async () => {
		const value = authorityFixture();
		await value.authority.createRun(runCommand());
		await seedPreparedTrackView(value);
		expect(
			await value.authority.createFirstSegment(firstSegmentCommand()),
		).toMatchObject({
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			workflowId: WORKFLOW_ID,
			segmentId: SEGMENT_ID,
			attempt: null,
			outputTransferRequestId: null,
		});
		await expect(
			value.authority.createFirstSegment({
				...firstSegmentCommand(),
				workflowId: 'stale-workflow',
			}),
		).rejects.toMatchObject({ code: 'STALE_AUTHORITY' });
		await expect(
			value.authority.workflowContext({
				ownerId: OWNER_ID,
				analysisId: ANALYSIS_ID,
				runId: RUN_ID,
				workflowId: 'stale-workflow',
				segmentId: SEGMENT_ID,
			}),
		).rejects.toMatchObject({ code: 'STALE_AUTHORITY' });
		await expect(
			value.authority.workflowContext({
				ownerId: OWNER_ID,
				analysisId: ANALYSIS_ID,
				runId: RUN_ID,
				workflowId: WORKFLOW_ID,
				segmentId: SECOND_SEGMENT_ID,
			}),
		).rejects.toMatchObject({ code: 'NOT_FOUND' });
		await expect(
			value.authority.createFirstSegment({
				...firstSegmentCommand(),
				order: 1,
				segmentId: SECOND_SEGMENT_ID,
				seed: {
					kind: 'reidentification',
					sourceId: REIDENTIFICATION_ID,
					value: submissionFixture().trackingRequest.subjectSeed,
				},
			}),
		).rejects.toMatchObject({ code: 'CONFLICT' });
	});

	test('projects D1-owned queued, running, and cancelled public lifecycle', async () => {
		const value = authorityFixture();
		await value.authority.createRun(runCommand());
		expect(
			await value.authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({
			lifecycle: 'queued',
			progress: 0,
			waitReason: 'waiting-for-provider',
		});
		await expect(
			value.authority.publicState(OWNER_ID, 'other-analysis', RUN_ID),
		).rejects.toMatchObject({ code: 'NOT_FOUND' });
		await seedPreparedTrackView(value);
		await value.authority.createFirstSegment(firstSegmentCommand());
		expect(
			await value.authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({
			lifecycle: 'queued',
			waitReason: 'waiting-for-capacity',
		});
		await value.authority.activateAttempt(attemptCommand());
		await value.authority.transitionAttempt({
			...attemptWitness(),
			expectedState: 'active',
			nextState: 'active',
			progress: 17,
			safeFailureCode: null,
			updatedAt: LATER,
		});
		expect(
			await value.authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({ lifecycle: 'running', progress: 0, waitReason: null });
		await value.authority.fenceRun({
			ownerId: OWNER_ID,
			runId: RUN_ID,
			expectedVersion: 1,
			status: 'cancelled',
			completedAt: LATER,
		});
		expect(
			await value.authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({ lifecycle: 'cancelled', progress: 0 });
	});

	test('projects replacement as cancellation and run failure without leaking detail', async () => {
		const replaced = authorityFixture();
		await replaced.authority.createRun(runCommand());
		await replaced.authority.fenceRun({
			ownerId: OWNER_ID,
			runId: RUN_ID,
			expectedVersion: 1,
			status: 'replaced',
			completedAt: LATER,
		});
		expect(
			await replaced.authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({ lifecycle: 'cancelled', safeFailureCode: null });

		fixture?.close();
		fixture = undefined;
		const failed = authorityFixture();
		await failed.authority.createRun(runCommand());
		await failed.authority.fenceRun({
			ownerId: OWNER_ID,
			runId: RUN_ID,
			expectedVersion: 1,
			status: 'failed',
			completedAt: LATER,
		});
		expect(
			await failed.authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({
			lifecycle: 'failed',
			safeFailureCode: 'TRACKING_PROVIDER_FAILED',
		});
	});

	test.each([
		'TRACKING_PROVIDER_UNAVAILABLE',
		'TRACKING_PROVIDER_FAILED',
		'TRACKING_ARTIFACT_INVALID',
		'PRIVATE_PROVIDER_DETAIL',
	])('normalizes failed-attempt public code %s', async (safeFailureCode) => {
		const value = await createAttemptAuthority();
		await value.authority.transitionAttempt({
			...attemptWitness(),
			expectedState: 'active',
			nextState: 'failed',
			progress: 23,
			safeFailureCode,
			updatedAt: LATER,
		});
		expect(
			await value.authority.publicState(OWNER_ID, ANALYSIS_ID, RUN_ID),
		).toMatchObject({
			lifecycle: 'failed',
			progress: 0,
			safeFailureCode: safeFailureCode.startsWith('TRACKING_')
				? safeFailureCode
				: 'TRACKING_PROVIDER_FAILED',
		});
	});
});
