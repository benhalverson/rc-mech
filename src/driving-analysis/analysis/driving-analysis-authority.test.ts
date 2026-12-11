import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { defaultAppDependencies } from '../../app-dependencies';
import {
	authRateLimit,
	car,
	driveSession,
	drivingAnalysis,
	owner,
	raceVideo,
	raceVideoValidation,
	trackCorner,
	trackLayout,
	trackMapReferenceFrame,
	trackMapVersion,
} from '../../schema';
import { inferenceProfileFixture } from '../../testing/driving-analysis-tracking-fixtures';
import {
	createHonoFixture,
	MockR2Controller,
} from '../../testing/hono-fixture';
import {
	preparationDigestFixture,
	preparedDescriptorFixture,
	preparedObjectsFixture,
	trackingRunInputFixture,
} from '../../testing/prepared-track-view-fixtures';
import { createSqliteD1, type SqliteD1Fixture } from '../../testing/sqlite-d1';
import type { AppEnv } from '../../types';
import { RaceRecordingAuthority } from '../race-recording/race-recording-authority';
import { RaceVideoValidationAuthority } from '../race-recording/race-video-validation-authority';
import type { SourceFrameResult } from '../race-recording/subject-frame-contracts';
import { createSubjectFrameRoutes } from '../race-recording/subject-frame-routes';
import { SubjectFrames } from '../race-recording/subject-frames';
import {
	inferenceProfileAuthority,
	trackingRun,
	trackingRunInput,
} from '../tracking/authority-schema';
import { PreparedTrackViewAuthority } from '../tracking/prepared-track-view-authority';
import { TrackingAuthority } from '../tracking/tracking-authority';
import { digestTrackingRunInput } from '../tracking/tracking-run-input';
import { createAnalysisLifecycle } from './analysis-lifecycle';
import {
	DrivingAnalysisAuthority,
	DrivingAnalysisAuthorityError,
} from './driving-analysis-authority';

const OWNER_ID = 'owner-1';
const CAR_ID = '11111111-1111-4111-8111-111111111111';
const DRIVE_ID = '22222222-2222-4222-8222-222222222222';
const RACE_VIDEO_ID = '33333333-3333-4333-8333-333333333333';
const MAP_VERSION_ID = '44444444-4444-4444-8444-444444444444';
const REQUEST_ID = '55555555-5555-4555-8555-555555555555';
const ANALYSIS_ID = '66666666-6666-4666-8666-666666666666';
const RETRY_WORKFLOW_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NOW = new Date('2026-08-17T18:00:00.000Z');

const migrationDirectory = resolve(
	dirname(fileURLToPath(import.meta.url)),
	'../../../migrations',
);
const drivingAnalysisMigration = readFileSync(
	resolve(migrationDirectory, '0026_driving_analysis_creation.sql'),
	'utf8',
);
const migrations = readdirSync(migrationDirectory)
	.filter((name) => /^\d+.*\.sql$/.test(name))
	.sort()
	.map((name) => readFileSync(resolve(migrationDirectory, name), 'utf8'))
	.join('\n');

let sqlite: SqliteD1Fixture | undefined;

afterEach(() => {
	sqlite?.close();
	sqlite = undefined;
	vi.restoreAllMocks();
});

const seedReadyInput = async (database: D1Database) => {
	const orm = drizzle(database);
	const timestamp = NOW.toISOString();
	await orm.insert(owner).values({
		id: OWNER_ID,
		name: 'Owner',
		email: 'owner@example.com',
		emailVerified: true,
		createdAt: NOW,
		updatedAt: NOW,
		timezone: 'UTC',
	});
	await orm.insert(car).values({
		id: CAR_ID,
		ownerId: OWNER_ID,
		name: 'Buggy',
		createdAt: timestamp,
	});
	await orm.insert(driveSession).values({
		id: DRIVE_ID,
		carId: CAR_ID,
		startedAt: timestamp,
	});
	await orm.insert(raceVideo).values({
		id: RACE_VIDEO_ID,
		ownerId: OWNER_ID,
		carId: CAR_ID,
		driveSessionId: DRIVE_ID,
		requestId: '77777777-7777-4777-8777-777777777777',
		objectKey: `race-recordings/${CAR_ID}/${DRIVE_ID}/${RACE_VIDEO_ID}`,
		multipartUploadId: 'upload-1',
		fileName: 'Main race.mov',
		contentType: 'video/quicktime',
		declaredSize: 1024,
		actualSize: 1024,
		partSize: 10 * 1024 * 1024,
		status: 'validating',
		createdAt: timestamp,
		updatedAt: timestamp,
		expiresAt: new Date('2026-08-18T18:00:00.000Z').toISOString(),
		completedAt: timestamp,
	});
	await orm.insert(raceVideoValidation).values({
		raceVideoId: RACE_VIDEO_ID,
		validationId: '88888888-8888-4888-8888-888888888888',
		status: 'ready',
		stateVersion: 2,
		byteCount: 1024,
		durationMs: 1_200_000,
		width: 1920,
		height: 1080,
		videoCodec: 'h264',
		audioCodecsJson: '[]',
		containerFormatsJson: '["mov"]',
		decodedFrameCount: 36_000,
		averageFrameRateNumerator: 30,
		averageFrameRateDenominator: 1,
		timeBaseNumerator: 1,
		timeBaseDenominator: 90_000,
		sampleAspectRatioNumerator: 1,
		sampleAspectRatioDenominator: 1,
		displayAspectRatioNumerator: 16,
		displayAspectRatioDenominator: 9,
		startTimeMs: 0,
		checksumSha256: 'a'.repeat(64),
		startedAt: timestamp,
		updatedAt: timestamp,
		completedAt: timestamp,
	});
	await orm.insert(trackLayout).values({
		id: '99999999-9999-4999-8999-999999999999',
		name: 'Indoor clay',
		status: 'active',
		createdBy: OWNER_ID,
		createdAt: timestamp,
		updatedAt: timestamp,
	});
	await orm.insert(trackMapVersion).values({
		id: MAP_VERSION_ID,
		layoutId: '99999999-9999-4999-8999-999999999999',
		version: 1,
		stateVersion: 1,
		status: 'draft',
		createdBy: OWNER_ID,
		createdAt: timestamp,
		updatedAt: timestamp,
	});
	await orm.insert(trackCorner).values({
		id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
		mapVersionId: MAP_VERSION_ID,
		key: 'turn-one',
		name: 'Turn one',
		order: 1,
		entryStartX: 0.1,
		entryStartY: 0.1,
		entryEndX: 0.2,
		entryEndY: 0.2,
		entryDirection: 'forward',
		exitStartX: 0.3,
		exitStartY: 0.3,
		exitEndX: 0.4,
		exitEndY: 0.4,
		exitDirection: 'forward',
		viewX: 0,
		viewY: 0,
		viewWidth: 1,
		viewHeight: 1,
	});
	await orm.insert(trackMapReferenceFrame).values({
		id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
		mapVersionId: MAP_VERSION_ID,
		raceVideoId: RACE_VIDEO_ID,
		timestampMs: 1000,
		objectKey: `track-map-reference-frames/${MAP_VERSION_ID}/frame.jpg`,
		byteCount: 3,
		checksumSha256: 'a'.repeat(64),
		contentType: 'image/jpeg',
		createdBy: OWNER_ID,
		createdAt: timestamp,
	});
	await orm
		.update(trackMapVersion)
		.set({
			status: 'approved',
			stateVersion: 2,
			approvedBy: OWNER_ID,
			approvedAt: timestamp,
			updatedAt: timestamp,
		})
		.run();
};

const input = () => ({
	requestId: REQUEST_ID,
	raceVideoId: RACE_VIDEO_ID,
	approvedTrackMapVersionId: MAP_VERSION_ID,
	raceWindow: { startTimestampMs: 120_000, endTimestampMs: 720_000 },
	subjectSeed: {
		timestampMs: 180_000,
		frameIndex: 1800,
		identity: 'subject-1',
		box: { x: 0.25, y: 0.4, width: 0.08, height: 0.06 },
	},
});

const command = () => ({
	ownerId: OWNER_ID,
	carId: CAR_ID,
	driveSessionId: DRIVE_ID,
	input: input(),
});

const fixture = async () => {
	sqlite = createSqliteD1();
	sqlite.exec(migrations);
	await seedReadyInput(sqlite.database);
	const startProcessing = vi.fn(async () => undefined);
	const verifySubjectFrame = vi.fn(async () => undefined);
	const authority = new DrivingAnalysisAuthority(sqlite.database, {
		clock: () => NOW,
		id: () => ANALYSIS_ID,
		workflowId: () => RETRY_WORKFLOW_ID,
		startProcessing,
		verifySubjectFrame,
	});
	return {
		authority,
		startProcessing,
		verifySubjectFrame,
		database: drizzle(sqlite.database),
		binding: sqlite.database,
	};
};

const seedPreparedAnalysis = async (binding: D1Database) => {
	const template = trackingRunInputFixture();
	const pinned = trackingRunInputFixture({
		runId: RETRY_WORKFLOW_ID,
		raceVideoId: RACE_VIDEO_ID,
		sourceObjectKey: `race-recordings/${CAR_ID}/${DRIVE_ID}/${RACE_VIDEO_ID}`,
		sourceByteCount: 1024,
		sourceChecksumSha256: 'a'.repeat(64),
		sourceLayout: { ...template.sourceLayout, width: 1920, height: 1080 },
	});
	const inputDigest = await digestTrackingRunInput(pinned);
	await new TrackingAuthority(binding).createRun({
		runId: RETRY_WORKFLOW_ID,
		ownerId: OWNER_ID,
		analysisId: ANALYSIS_ID,
		workflowId: ANALYSIS_ID,
		sequence: 1,
		profile: inferenceProfileFixture(),
		inputDigest,
		createdAt: NOW.toISOString(),
	});
	const prepared = new PreparedTrackViewAuthority(binding);
	await prepared.pinRunInput({
		ownerId: OWNER_ID,
		input: pinned,
		createdAt: NOW.toISOString(),
	});
	const objects = preparedObjectsFixture();
	await prepared.acceptPreparedTrackView({
		ownerId: OWNER_ID,
		runId: RETRY_WORKFLOW_ID,
		expectedRunVersion: 1,
		expectedInputDigest: inputDigest,
		descriptor: {
			...preparedDescriptorFixture(preparationDigestFixture(pinned)),
			caseId: RETRY_WORKFLOW_ID,
			sourceByteCount: 1024,
			sourceChecksumSha256: 'a'.repeat(64),
		},
		objects,
		deleteAfter: '2026-08-18T18:00:00.000Z',
		createdAt: NOW.toISOString(),
	});
	return objects;
};

const expectCode = async (
	promise: Promise<unknown>,
	code: DrivingAnalysisAuthorityError['code'],
) => {
	await expect(promise).rejects.toMatchObject({
		name: 'DrivingAnalysisAuthorityError',
		code,
	});
};

describe('DrivingAnalysisAuthority', () => {
	test('paginates retained history newest first, breaking timestamp ties by id', async () => {
		const { authority, database } = await fixture();
		await authority.create(command());
		const [template] = await database.select().from(drivingAnalysis);
		const ids = Array.from({ length: 10 }, () => crypto.randomUUID()).sort();
		const createdAt = new Date(NOW.getTime() + 1000).toISOString();
		for (const id of ids) {
			await database.insert(drivingAnalysis).values({
				...template,
				id,
				requestId: crypto.randomUUID(),
				workflowId: id,
				createdAt,
				updatedAt: createdAt,
			});
		}
		const first = await authority.list(OWNER_ID, CAR_ID, DRIVE_ID);
		expect(first.drivingAnalyses.map(({ id }) => id)).toEqual(
			[...ids].reverse(),
		);
		expect(first.nextCursor).toBe(ids[0]);
		const second = await authority.list(OWNER_ID, CAR_ID, DRIVE_ID, ids[0]);
		expect(second.drivingAnalyses.map(({ id }) => id)).toEqual([ANALYSIS_ID]);
		expect(second.nextCursor).toBeNull();
		const withinTie = await authority.list(OWNER_ID, CAR_ID, DRIVE_ID, ids[1]);
		expect(withinTie.drivingAnalyses.map(({ id }) => id)).toEqual([
			ids[0],
			ANALYSIS_ID,
		]);
	});

	test('requires an owned session and an analysis cursor from that same session', async () => {
		const { authority, database } = await fixture();
		await authority.create(command());
		await expectCode(
			authority.list('other-owner', CAR_ID, DRIVE_ID),
			'NOT_FOUND',
		);
		for (const cursor of ['invalid', crypto.randomUUID()]) {
			await expectCode(
				authority.list(OWNER_ID, CAR_ID, DRIVE_ID, cursor),
				'INVALID_INPUT',
			);
		}
		const otherCar = crypto.randomUUID();
		await database.insert(car).values({
			id: otherCar,
			ownerId: OWNER_ID,
			name: 'Truggy',
			createdAt: NOW.toISOString(),
		});
		for (const carId of [CAR_ID, otherCar]) {
			const driveId = crypto.randomUUID();
			await database.insert(driveSession).values({
				id: driveId,
				carId,
				startedAt: NOW.toISOString(),
			});
			await expectCode(
				authority.list(OWNER_ID, carId, driveId, ANALYSIS_ID),
				'INVALID_INPUT',
			);
		}
	});

	test('skips a result removed during hydration and propagates other read failures', async () => {
		const { authority } = await fixture();
		await authority.create(command());
		const get = vi.spyOn(authority, 'get');
		get.mockRejectedValueOnce(
			new DrivingAnalysisAuthorityError('NOT_FOUND', 'Removed'),
		);
		await expect(authority.list(OWNER_ID, CAR_ID, DRIVE_ID)).resolves.toEqual({
			drivingAnalyses: [],
			nextCursor: null,
		});
		for (const failure of [
			new DrivingAnalysisAuthorityError('CONFLICT', 'Conflicting state'),
			new Error('Storage failure'),
		]) {
			get.mockRejectedValueOnce(failure);
			await expect(authority.list(OWNER_ID, CAR_ID, DRIVE_ID)).rejects.toBe(
				failure,
			);
		}
	});

	test('creation replay does not restart a terminal workflow', async () => {
		const { authority, startProcessing } = await fixture();
		await authority.create(command());
		await authority.cancel(OWNER_ID, ANALYSIS_ID, 1);
		startProcessing.mockClear();
		await expect(authority.create(command())).resolves.toMatchObject({
			created: false,
			analysis: { status: 'cancelled' },
		});
		expect(startProcessing).not.toHaveBeenCalled();
	});
	test('a source deletion that wins after retry preflight prevents a fresh workflow', async () => {
		const { authority, database, binding, startProcessing } = await fixture();
		await authority.create(command());
		await database
			.update(drivingAnalysis)
			.set({ status: 'failed', stateVersion: 2 })
			.where(eq(drivingAnalysis.id, ANALYSIS_ID));
		const recording = new RaceRecordingAuthority(
			binding,
			new MockR2Controller().bucket,
		);
		const batch = binding.batch.bind(binding);
		vi.spyOn(binding, 'batch').mockImplementationOnce(async (statements) => {
			await recording.remove({ ownerId: OWNER_ID, recordingId: RACE_VIDEO_ID });
			return batch(statements);
		});
		await expect(
			authority.retry(OWNER_ID, ANALYSIS_ID, 2),
		).rejects.toMatchObject({ code: 'CONFLICT' });
		expect(startProcessing).toHaveBeenCalledTimes(1);
		expect(await authority.get(OWNER_ID, ANALYSIS_ID)).toMatchObject({
			status: 'failed',
			stateVersion: 2,
		});
	});
	test.each([
		null,
		'TRACKING_PROVIDER_UNAVAILABLE',
		'TRACKING_ARTIFACT_INVALID',
	])('exposes safe retry eligibility for failure %s', async (code) => {
		const { authority, database, binding } = await fixture();
		await authority.create(command());
		await database
			.update(drivingAnalysis)
			.set({ status: 'failed', stateVersion: 2 })
			.where(eq(drivingAnalysis.id, ANALYSIS_ID));
		if (code) {
			await seedPreparedAnalysis(binding);
			await database
				.update(trackingRun)
				.set({
					status: 'failed',
					version: 2,
					safeFailureCode: code,
					completedAt: NOW.toISOString(),
				})
				.where(eq(trackingRun.id, RETRY_WORKFLOW_ID));
		}
		const lifecycle = createAnalysisLifecycle({
			binding,
			bucket: new MockR2Controller().bucket,
			startCancellation: async () => undefined,
		});
		expect(await lifecycle.get(OWNER_ID, ANALYSIS_ID)).toMatchObject({
			canRetry: code !== 'TRACKING_ARTIFACT_INVALID',
			failure: {
				code:
					code === 'TRACKING_ARTIFACT_INVALID'
						? 'PROCESSING_REJECTED'
						: 'PROCESSING_UNAVAILABLE',
				retryable: code !== 'TRACKING_ARTIFACT_INVALID',
			},
		});
		if (code === 'TRACKING_ARTIFACT_INVALID')
			await expect(
				authority.retry(OWNER_ID, ANALYSIS_ID, 2),
			).rejects.toMatchObject({ code: 'TERMINAL_FAILURE' });
	});
	test('a deletion CAS loser cannot fence a run or dispatch cancellation', async () => {
		const { authority, database, binding } = await fixture();
		await authority.create(command());
		await seedPreparedAnalysis(binding);
		const batch = binding.batch.bind(binding);
		vi.spyOn(binding, 'batch').mockImplementationOnce(async (statements) => {
			await database
				.update(drivingAnalysis)
				.set({ status: 'running', stateVersion: 2 })
				.where(eq(drivingAnalysis.id, ANALYSIS_ID));
			return batch(statements);
		});
		const dispatch = vi.fn(async () => undefined);
		const lifecycle = createAnalysisLifecycle({
			binding,
			bucket: new MockR2Controller().bucket,
			startCancellation: dispatch,
		});
		await expect(
			lifecycle.remove({
				ownerId: OWNER_ID,
				analysisId: ANALYSIS_ID,
				expectedStateVersion: 1,
			}),
		).rejects.toMatchObject({ code: 'CONFLICT' });
		expect(dispatch).not.toHaveBeenCalled();
		expect(await database.select().from(trackingRun)).toMatchObject([
			{ status: 'active', version: 1 },
		]);
	});
	test('rejects an unverified source frame before creating immutable analysis or starting work', async () => {
		const value = await fixture();
		value.verifySubjectFrame.mockRejectedValue(
			new DrivingAnalysisAuthorityError(
				'INVALID_INPUT',
				'Subject frame does not match the source',
			),
		);
		await expect(value.authority.create(command())).rejects.toMatchObject({
			code: 'INVALID_INPUT',
		});
		expect(value.verifySubjectFrame).toHaveBeenCalledWith(command());
		expect(value.startProcessing).not.toHaveBeenCalled();
		expect(await value.database.select().from(drivingAnalysis)).toEqual([]);
	});
	test('retries failed media deletion and revisits deleted tombstones for late uploads', async () => {
		const { authority, binding } = await fixture();
		await authority.create(command());
		const objects = await seedPreparedAnalysis(binding);
		const r2 = new MockR2Controller();
		for (const object of objects)
			r2.seed(object.objectKey, new Uint8Array([1]));
		const removeObject = vi
			.spyOn(r2.bucket, 'delete')
			.mockRejectedValueOnce(new Error('private storage location'));
		let now = NOW;
		const dispatch = vi.fn(async () => undefined);
		const lifecycle = createAnalysisLifecycle({
			binding,
			bucket: r2.bucket,
			clock: () => now,
			startCancellation: dispatch,
		});
		await expect(
			lifecycle.remove({
				ownerId: OWNER_ID,
				analysisId: ANALYSIS_ID,
				expectedStateVersion: 7,
			}),
		).rejects.toMatchObject({ code: 'CONFLICT' });
		dispatch.mockRejectedValueOnce(new Error('private workflow detail'));
		await expect(
			lifecycle.remove({
				ownerId: OWNER_ID,
				analysisId: ANALYSIS_ID,
				expectedStateVersion: 1,
			}),
		).rejects.toMatchObject({ code: 'WORKFLOW_UNAVAILABLE' });
		await lifecycle.remove({
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			expectedStateVersion: 1,
		});
		await lifecycle.cleanup(10);
		expect(await lifecycle.get(OWNER_ID, ANALYSIS_ID)).toMatchObject({
			status: 'deleting',
			permanent: false,
		});
		await lifecycle.cleanup(10);
		expect(
			await lifecycle.remove({
				ownerId: OWNER_ID,
				analysisId: ANALYSIS_ID,
				expectedStateVersion: 1,
			}),
		).toMatchObject({ status: 'deleted', permanent: true });
		expect(r2.objects.size).toBe(0);
		removeObject.mockRestore();
		r2.seed(objects[0].objectKey, new Uint8Array([2]));
		await lifecycle.cleanup(10);
		expect(r2.objects.size).toBe(1);
		now = new Date(NOW.getTime() + 86_400_000);
		await lifecycle.cleanup(10);
		expect(r2.objects.size).toBe(0);
	});
	test('terminal tracking publication fences the run and fixes its retention timestamp', async () => {
		const { authority, database, binding } = await fixture();
		await authority.create(command());
		await database
			.update(drivingAnalysis)
			.set({
				status: 'running',
				stage: 'tracking',
				progress: 21,
				stateVersion: 2,
			})
			.where(eq(drivingAnalysis.id, ANALYSIS_ID));
		await new TrackingAuthority(binding).createRun({
			runId: RETRY_WORKFLOW_ID,
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			workflowId: ANALYSIS_ID,
			sequence: 1,
			profile: inferenceProfileFixture(),
			inputDigest: 'a'.repeat(64),
			createdAt: NOW.toISOString(),
		});
		const state = {
			runId: RETRY_WORKFLOW_ID,
			lifecycle: 'failed' as const,
			stage: 'tracking' as const,
			progress: 30,
			waitReason: null,
			safeFailureCode: 'TRACKING_PROVIDER_FAILED' as const,
		};
		await authority.publishTrackingState(
			OWNER_ID,
			ANALYSIS_ID,
			state,
			NOW.toISOString(),
		);
		await authority.publishTrackingState(
			OWNER_ID,
			ANALYSIS_ID,
			state,
			'2026-08-17T19:00:00.000Z',
		);
		expect(await database.select().from(trackingRun)).toMatchObject([
			{ status: 'failed', completedAt: NOW.toISOString(), version: 2 },
		]);
	});
	test('replays a retry command after a lost response without creating another generation', async () => {
		const { authority, database, startProcessing } = await fixture();
		await authority.create(command());
		await database
			.update(drivingAnalysis)
			.set({ status: 'failed', stateVersion: 2 })
			.where(eq(drivingAnalysis.id, ANALYSIS_ID));
		startProcessing.mockRejectedValueOnce(new Error('dispatch unavailable'));
		const commandId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
		await expect(
			authority.retry(OWNER_ID, ANALYSIS_ID, 9, commandId),
		).rejects.toMatchObject({ code: 'CONFLICT' });
		await expect(
			authority.retry(OWNER_ID, ANALYSIS_ID, 2, commandId),
		).rejects.toMatchObject({ code: 'WORKFLOW_UNAVAILABLE' });
		await expect(
			authority.retry(OWNER_ID, ANALYSIS_ID, 2, commandId),
		).resolves.toMatchObject({
			retried: false,
			analysis: { stateVersion: 3, status: 'queued' },
		});
		await expect(
			authority.retry(OWNER_ID, ANALYSIS_ID, 3, commandId),
		).rejects.toMatchObject({ code: 'CONFLICT' });
		await database
			.update(drivingAnalysis)
			.set({ status: 'running', stateVersion: 4 })
			.where(eq(drivingAnalysis.id, ANALYSIS_ID));
		await expect(
			authority.retry(OWNER_ID, ANALYSIS_ID, 2, commandId),
		).resolves.toMatchObject({ retried: false, analysis: { stateVersion: 4 } });
	});
	test('deletion fences active work, hides evidence, and retains a minimal owner-scoped tombstone after cleanup', async () => {
		const { authority, binding } = await fixture();
		await authority.create(command());
		const r2 = new MockR2Controller();
		const workflow = {
			createBatch: async () => [{ id: ANALYSIS_ID + '-cancel' }],
			get: async () => ({ terminate: async () => undefined }),
		} as unknown as Env['DRIVING_ANALYSIS_WORKFLOW'];
		const lifecycle = defaultAppDependencies.analysisLifecycle({
			...createHonoFixture().env,
			DB: binding,
			ANALYSIS_MEDIA: r2.bucket,
			DRIVING_ANALYSIS_WORKFLOW: workflow,
		});
		await expect(
			lifecycle.remove({
				ownerId: 'other-owner',
				analysisId: ANALYSIS_ID,
				expectedStateVersion: 1,
			}),
		).rejects.toMatchObject({ code: 'NOT_FOUND' });
		await expect(
			lifecycle.remove({
				ownerId: OWNER_ID,
				analysisId: ANALYSIS_ID,
				expectedStateVersion: 1,
			}),
		).resolves.toMatchObject({
			analysisId: ANALYSIS_ID,
			status: 'deleting',
			stateVersion: 2,
			permanent: false,
		});
		await expect(authority.get(OWNER_ID, ANALYSIS_ID)).rejects.toMatchObject({
			code: 'NOT_FOUND',
		});
		await lifecycle.cleanup(10);
		await expect(lifecycle.get(OWNER_ID, ANALYSIS_ID)).resolves.toEqual({
			analysisId: ANALYSIS_ID,
			status: 'deleted',
			stateVersion: 3,
			permanent: true,
			canCancel: false,
			canRetry: false,
			failure: null,
		});
		await expect(
			lifecycle.get('other-owner', ANALYSIS_ID),
		).rejects.toMatchObject({ code: 'NOT_FOUND' });
		await expect(authority.create(command())).rejects.toMatchObject({
			code: 'NOT_FOUND',
		});
	});
	test('fences the current run and analysis before cancellation dispatch, then replays after dispatch failure', async () => {
		const { authority, database, startProcessing, binding } = await fixture();
		await authority.create(command());
		const tracking = new TrackingAuthority(binding);
		const run = await tracking.createRun({
			runId: RETRY_WORKFLOW_ID,
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			workflowId: ANALYSIS_ID,
			sequence: 1,
			profile: inferenceProfileFixture(),
			inputDigest: 'a'.repeat(64),
			createdAt: NOW.toISOString(),
		});
		await expectCode(
			authority.cancel('another-owner', ANALYSIS_ID, 1),
			'NOT_FOUND',
		);
		await expectCode(authority.cancel(OWNER_ID, ANALYSIS_ID, 2), 'CONFLICT');
		startProcessing.mockImplementationOnce(async () => {
			expect(await database.select().from(trackingRun)).toMatchObject([
				{ status: 'cancelled', version: 2 },
			]);
			expect(await authority.get(OWNER_ID, ANALYSIS_ID)).toMatchObject({
				status: 'cancelled',
				stateVersion: 2,
			});
			throw new Error('secret dispatch detail');
		});
		await expectCode(
			authority.cancel(OWNER_ID, ANALYSIS_ID, 1),
			'WORKFLOW_UNAVAILABLE',
		);
		await expect(
			authority.cancel(OWNER_ID, ANALYSIS_ID, 1),
		).resolves.toMatchObject({ status: 'cancelled', stateVersion: 2 });
		expect(startProcessing).toHaveBeenLastCalledWith(
			expect.objectContaining({ cancellation: true, workflowId: ANALYSIS_ID }),
		);
		expect(await database.select().from(trackingRun)).toMatchObject([
			{ id: run.id, version: 2, completedAt: NOW.toISOString() },
		]);
	});

	test('rejects cancellation after a completed workflow', async () => {
		const { authority, database } = await fixture();
		await authority.create(command());
		await database
			.update(drivingAnalysis)
			.set({ status: 'running', stateVersion: 2 })
			.where(eq(drivingAnalysis.id, ANALYSIS_ID));
		await database
			.update(drivingAnalysis)
			.set({
				status: 'completed',
				stage: 'finalization',
				progress: 100,
				stateVersion: 3,
			})
			.where(eq(drivingAnalysis.id, ANALYSIS_ID));
		await expectCode(authority.cancel(OWNER_ID, ANALYSIS_ID, 3), 'CONFLICT');
	});

	test('a cancellation CAS loser performs no dispatch or run fencing', async () => {
		const { authority, database, startProcessing, binding } = await fixture();
		await authority.create(command());
		const original = binding.batch.bind(binding);
		vi.spyOn(binding, 'batch').mockImplementationOnce(async (statements) => {
			await database
				.update(drivingAnalysis)
				.set({ status: 'running', stateVersion: 2 })
				.where(eq(drivingAnalysis.id, ANALYSIS_ID));
			return original(statements);
		});
		await expectCode(authority.cancel(OWNER_ID, ANALYSIS_ID, 1), 'CONFLICT');
		expect(startProcessing).toHaveBeenCalledTimes(1);
	});
	test('returns only the owner-scoped validated recording source facts', async () => {
		const value = await fixture();
		await value.authority.create(command());
		await expect(
			value.authority.preparationSource(OWNER_ID, ANALYSIS_ID),
		).resolves.toEqual({
			objectKey: `race-recordings/${CAR_ID}/${DRIVE_ID}/${RACE_VIDEO_ID}`,
			byteCount: 1024,
			checksumSha256: 'a'.repeat(64),
		});
		await expect(
			value.authority.preparationSource('user-1', ANALYSIS_ID),
		).rejects.toMatchObject({ code: 'CONFLICT' });
	});

	test('keeps lifecycle triggers compatible with the remote D1 migration parser', () => {
		const lifecycleTrigger = drivingAnalysisMigration.split(
			'CREATE TRIGGER driving_analysis_lifecycle_transition',
		)[1];
		expect(lifecycleTrigger).toBeDefined();
		expect(lifecycleTrigger).not.toContain('CASE');
	});

	test('pins immutable creation inputs and replays one client request identity', async () => {
		const { authority, startProcessing } = await fixture();
		const created = await authority.create(command());
		expect(created).toMatchObject({
			created: true,
			analysis: {
				id: ANALYSIS_ID,
				requestId: REQUEST_ID,
				carId: CAR_ID,
				driveSessionId: DRIVE_ID,
				raceVideoId: RACE_VIDEO_ID,
				raceWindow: input().raceWindow,
				approvedTrackMapVersionId: MAP_VERSION_ID,
				subjectSeed: input().subjectSeed,
				sourceLayout: {
					version: 'fixed-track-view.v1',
					width: 1920,
					height: 1080,
					trackView: { x: 0, y: 1 / 3, width: 1, height: 2 / 3 },
				},
				status: 'queued',
				stage: 'preparation',
				progress: 0,
				stateVersion: 1,
				createdAt: NOW.toISOString(),
				updatedAt: NOW.toISOString(),
			},
		});
		expect(created.analysis.sourceLayout.digest).toMatch(/^[0-9a-f]{64}$/);
		expect(startProcessing).toHaveBeenCalledWith({
			kind: 'analysis-creation.v1',
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			workflowId: ANALYSIS_ID,
			workflowSequence: 1,
			expectedStateVersion: 1,
		});

		await expect(authority.create(command())).resolves.toEqual({
			analysis: created.analysis,
			created: false,
		});
		expect(startProcessing).toHaveBeenCalledTimes(2);

		await expectCode(
			authority.create({
				...command(),
				input: {
					...input(),
					subjectSeed: {
						...input().subjectSeed,
						box: { ...input().subjectSeed.box, x: 0.3 },
					},
				},
			}),
			'CONFLICT',
		);
	});

	test('returns the winning immutable analysis when identical requests race', async () => {
		const { authority } = await fixture();
		if (!sqlite) throw new Error('SQLite fixture unavailable');
		// Release both request digests together so neither request observes an
		// already-created row before entering the insert race.
		const digest = crypto.subtle.digest.bind(crypto.subtle);
		const waitingDigests: (() => void)[] = [];
		let digestCount = 0;
		vi.spyOn(crypto.subtle, 'digest').mockImplementation(
			async (algorithm, data) => {
				const result = await digest(algorithm, data);
				digestCount += 1;
				if (digestCount <= 2) {
					await new Promise<void>((resolve) => {
						waitingDigests.push(resolve);
						if (waitingDigests.length === 2)
							for (const release of waitingDigests) release();
					});
				}
				return result;
			},
		);
		const peer = new DrivingAnalysisAuthority(sqlite.database, {
			verifySubjectFrame: async () => undefined,
			clock: () => NOW,
			id: () => 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
			startProcessing: async () => undefined,
		});
		const results = await Promise.all([
			authority.create(command()),
			peer.create(command()),
		]);
		expect(results.map(({ created }) => created).sort()).toEqual([false, true]);
		expect(results[0]?.analysis).toEqual(results[1]?.analysis);
	});

	test('publishes lifecycle progress through fenced monotonic D1 transitions', async () => {
		const { authority } = await fixture();
		await authority.create(command());
		const payload = {
			kind: 'analysis-creation.v1' as const,
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			workflowId: ANALYSIS_ID,
			workflowSequence: 1,
			expectedStateVersion: 1,
		};
		await expectCode(
			authority.beginPreparation(
				payload,
				ANALYSIS_ID,
				null as unknown as string,
			),
			'CONFLICT',
		);
		await expect(
			authority.beginPreparation(
				payload,
				ANALYSIS_ID,
				new Date('2026-08-17T18:00:01.000Z').toISOString(),
			),
		).resolves.toMatchObject({
			kind: 'published',
			analysis: {
				status: 'running',
				stage: 'preparation',
				progress: 0,
				stateVersion: 2,
			},
		});
		await expect(
			authority.publishPreparationProgress(
				{ ...payload, expectedStateVersion: 2 },
				ANALYSIS_ID,
				15,
				new Date('2026-08-17T18:00:02.000Z').toISOString(),
			),
		).resolves.toMatchObject({
			kind: 'published',
			analysis: { progress: 15, stateVersion: 3 },
		});
		await expect(
			authority.publishPreparationProgress(
				{ ...payload, expectedStateVersion: 2 },
				ANALYSIS_ID,
				15,
				new Date('2026-08-17T18:00:02.000Z').toISOString(),
			),
		).resolves.toMatchObject({
			kind: 'replayed',
			analysis: { progress: 15, stateVersion: 3 },
		});
		await expectCode(
			authority.publishPreparationProgress(
				{ ...payload, expectedStateVersion: 3 },
				ANALYSIS_ID,
				10,
				new Date('2026-08-17T18:00:03.000Z').toISOString(),
			),
			'CONFLICT',
		);
		await expect(authority.get(OWNER_ID, ANALYSIS_ID)).resolves.toMatchObject({
			progress: 15,
			stateVersion: 3,
		});
		await expect(
			authority.beginPreparation(
				payload,
				ANALYSIS_ID,
				new Date('2026-08-17T18:00:04.000Z').toISOString(),
			),
		).resolves.toMatchObject({ kind: 'replayed' });
		await expect(
			authority.beginPreparation(
				{ ...payload, expectedStateVersion: 3 },
				ANALYSIS_ID,
				new Date('2026-08-17T18:00:04.000Z').toISOString(),
			),
		).resolves.toEqual({ kind: 'stale' });
		await expect(
			authority.publishPreparationProgress(
				{ ...payload, expectedStateVersion: 2 },
				'77777777-7777-4777-8777-777777777777',
				15,
				new Date('2026-08-17T18:00:04.000Z').toISOString(),
			),
		).resolves.toEqual({ kind: 'stale' });
		await expect(
			authority.publishPreparationProgress(
				{ ...payload, expectedStateVersion: 2 },
				ANALYSIS_ID,
				20,
				new Date('2026-08-17T18:00:04.000Z').toISOString(),
			),
		).resolves.toEqual({ kind: 'stale' });
		await expect(
			authority.beginPreparation(
				{ ...payload, ownerId: 'another-owner' },
				ANALYSIS_ID,
				new Date('2026-08-17T18:00:04.000Z').toISOString(),
			),
		).resolves.toEqual({ kind: 'stale' });
		await expect(
			authority.beginPreparation(
				payload,
				'77777777-7777-4777-8777-777777777777',
				new Date('2026-08-17T18:00:04.000Z').toISOString(),
			),
		).resolves.toEqual({ kind: 'stale' });
		for (const progress of [0, 100, 1.5])
			await expectCode(
				authority.publishPreparationProgress(
					{ ...payload, expectedStateVersion: 3 },
					ANALYSIS_ID,
					progress,
					new Date('2026-08-17T18:00:04.000Z').toISOString(),
				),
				'INVALID_INPUT',
			);
		await expectCode(
			authority.publishPreparationProgress(
				{ ...payload, expectedStateVersion: 3 },
				ANALYSIS_ID,
				20,
				null as unknown as string,
			),
			'CONFLICT',
		);
	});

	test('publishes the transition from preparation into tracking', async () => {
		const { authority, database } = await fixture();
		await authority.create(command());
		const payload = {
			kind: 'analysis-creation.v1' as const,
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			workflowId: ANALYSIS_ID,
			workflowSequence: 1,
			expectedStateVersion: 1,
		};
		await authority.beginPreparation(
			payload,
			ANALYSIS_ID,
			new Date('2026-08-17T18:00:01.000Z').toISOString(),
		);
		await authority.publishPreparationProgress(
			{ ...payload, expectedStateVersion: 2 },
			ANALYSIS_ID,
			20,
			new Date('2026-08-17T18:00:02.000Z').toISOString(),
		);
		await expect(
			authority.publishTrackingStart(
				{ ...payload, expectedStateVersion: 3 },
				ANALYSIS_ID,
				3,
				new Date('2026-08-17T18:00:03.000Z').toISOString(),
			),
		).resolves.toMatchObject({
			kind: 'published',
			analysis: { stage: 'tracking', progress: 21, stateVersion: 4 },
		});
		await expect(
			authority.publishTrackingStart(
				{ ...payload, expectedStateVersion: 3 },
				ANALYSIS_ID,
				3,
				new Date('2026-08-17T18:00:03.000Z').toISOString(),
			),
		).resolves.toMatchObject({ kind: 'replayed' });
		await expect(
			authority.publishTrackingStart(
				{ ...payload, expectedStateVersion: 3 },
				'77777777-7777-4777-8777-777777777777',
				3,
				new Date('2026-08-17T18:00:04.000Z').toISOString(),
			),
		).resolves.toEqual({ kind: 'stale' });
		await expect(
			authority.publishTrackingState(
				OWNER_ID,
				ANALYSIS_ID,
				{
					runId: '99999999-9999-4999-8999-999999999999',
					lifecycle: 'running',
					stage: 'tracking',
					progress: 99,
					waitReason: null,
					safeFailureCode: null,
				},
				new Date('2026-08-17T18:00:04.000Z').toISOString(),
			),
		).resolves.toEqual({ kind: 'stale' });

		const profile = inferenceProfileFixture();
		await database.insert(inferenceProfileAuthority).values({
			profileDigest:
				'5abae405db4372b704fe5c0984d1d8a2ed02363a52fbeac5ea09b0f7ec7a6b58',
			contractVersion: profile.contractVersion,
			canonicalizationVersion: profile.canonicalizationVersion,
			configurationJson: JSON.stringify(profile),
			createdAt: NOW.toISOString(),
		});
		await database.insert(trackingRun).values({
			id: '99999999-9999-4999-8999-999999999999',
			analysisId: ANALYSIS_ID,
			ownerId: OWNER_ID,
			sequence: 1,
			workflowId: ANALYSIS_ID,
			profileDigest:
				'5abae405db4372b704fe5c0984d1d8a2ed02363a52fbeac5ea09b0f7ec7a6b58',
			inputDigest: 'b'.repeat(64),
			status: 'active',
			version: 1,
			createdAt: NOW.toISOString(),
			completedAt: null,
		});
		const trackingState = {
			runId: '99999999-9999-4999-8999-999999999999',
			lifecycle: 'running' as const,
			stage: 'tracking' as const,
			progress: 99,
			waitReason: null,
			safeFailureCode: null,
		};
		expect(await authority.get(OWNER_ID, ANALYSIS_ID)).toMatchObject({
			status: 'queued',
			waitReason: 'waiting-for-provider',
			safeFailureCode: null,
		});
		await expect(
			authority.publishTrackingState(
				OWNER_ID,
				ANALYSIS_ID,
				{
					...trackingState,
					lifecycle: 'queued',
					progress: 50,
					waitReason: 'waiting-for-provider',
				},
				NOW.toISOString(),
			),
		).resolves.toMatchObject({
			kind: 'published',
			analysis: { status: 'queued', stage: 'tracking', progress: 60 },
		});
		await expect(
			authority.publishTrackingState(
				OWNER_ID,
				ANALYSIS_ID,
				trackingState,
				new Date('2026-08-17T18:00:05.000Z').toISOString(),
			),
		).resolves.toMatchObject({
			kind: 'published',
			analysis: {
				lifecycle: 'tracking-complete',
				status: 'running',
				stage: 'tracking',
				progress: 99,
			},
		});
		await expect(
			authority.publishTrackingState(
				OWNER_ID,
				ANALYSIS_ID,
				{ ...trackingState, waitReason: 'waiting-for-capacity' },
				NOW.toISOString(),
			),
		).resolves.toMatchObject({
			analysis: {
				status: 'running',
				lifecycle: 'tracking',
				progress: 99,
				waitReason: 'waiting-for-capacity',
			},
		});
		await expect(
			authority.publishTrackingState(
				OWNER_ID,
				ANALYSIS_ID,
				trackingState,
				new Date('2026-08-17T18:00:05.000Z').toISOString(),
			),
		).resolves.toMatchObject({ kind: 'replayed' });
		await expect(
			authority.publishTrackingState(
				OWNER_ID,
				ANALYSIS_ID,
				{ ...trackingState, lifecycle: 'completed', progress: 100 },
				new Date('2026-08-17T18:00:05.000Z').toISOString(),
			),
		).resolves.toMatchObject({ kind: 'replayed' });
		await expect(
			authority.publishTrackingState(
				OWNER_ID,
				ANALYSIS_ID,
				{
					...trackingState,
					lifecycle: 'awaiting-reidentification',
				},
				new Date('2026-08-17T18:00:06.000Z').toISOString(),
			),
		).resolves.toMatchObject({
			kind: 'published',
			analysis: { lifecycle: 'awaiting-reidentification' },
		});
		await expect(
			authority.publishTrackingState(
				OWNER_ID,
				ANALYSIS_ID,
				{ ...trackingState, lifecycle: 'cancelled', progress: 75 },
				new Date('2026-08-17T18:00:07.000Z').toISOString(),
			),
		).resolves.toMatchObject({
			kind: 'published',
			analysis: { lifecycle: 'cancelled', progress: 80 },
		});
	});

	test('publishes current Workflow failures once and fences stale sequences', async () => {
		const { authority, database } = await fixture();
		await authority.create(command());
		const payload = {
			kind: 'analysis-creation.v1' as const,
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			workflowId: ANALYSIS_ID,
			workflowSequence: 1,
			expectedStateVersion: 1,
		};
		const profile = inferenceProfileFixture();
		const profileDigest =
			'5abae405db4372b704fe5c0984d1d8a2ed02363a52fbeac5ea09b0f7ec7a6b58';
		await database.insert(inferenceProfileAuthority).values({
			profileDigest,
			contractVersion: profile.contractVersion,
			canonicalizationVersion: profile.canonicalizationVersion,
			configurationJson: JSON.stringify(profile),
			createdAt: NOW.toISOString(),
		});
		await database.insert(trackingRun).values({
			id: '99999999-9999-4999-8999-999999999999',
			analysisId: ANALYSIS_ID,
			ownerId: OWNER_ID,
			sequence: 1,
			workflowId: ANALYSIS_ID,
			profileDigest,
			inputDigest: 'b'.repeat(64),
			status: 'active',
			version: 1,
			createdAt: NOW.toISOString(),
			completedAt: null,
		});
		await expect(
			authority.publishWorkflowFailure(
				payload,
				ANALYSIS_ID,
				'2026-08-17T18:00:01.000Z',
			),
		).resolves.toMatchObject({
			kind: 'published',
			analysis: { lifecycle: 'failed', status: 'failed', stateVersion: 2 },
		});
		const failedRun = await database
			.select()
			.from(trackingRun)
			.where(eq(trackingRun.workflowId, ANALYSIS_ID))
			.get();
		expect(failedRun?.status).toBe('failed');
		expect(failedRun?.completedAt).toBe('2026-08-17T18:00:01.000Z');
		await expect(
			authority.publishWorkflowFailure(
				payload,
				ANALYSIS_ID,
				'2026-08-17T18:00:02.000Z',
			),
		).resolves.toMatchObject({ kind: 'replayed' });
		await expect(
			authority.publishWorkflowFailure(
				{ ...payload, workflowSequence: 2 },
				ANALYSIS_ID,
				'2026-08-17T18:00:03.000Z',
			),
		).resolves.toEqual({ kind: 'stale' });
	});

	test('does not overwrite a terminal Workflow with a late failure', async () => {
		const { authority, database } = await fixture();
		await authority.create(command());
		const payload = {
			kind: 'analysis-creation.v1' as const,
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			workflowId: ANALYSIS_ID,
			workflowSequence: 1,
			expectedStateVersion: 1,
		};
		await authority.beginPreparation(
			payload,
			ANALYSIS_ID,
			'2026-08-17T18:00:01.000Z',
		);
		await database
			.update(drivingAnalysis)
			.set({
				status: 'completed',
				stage: 'finalization',
				progress: 100,
				stateVersion: 3,
				updatedAt: '2026-08-17T18:00:02.000Z',
			})
			.where(eq(drivingAnalysis.id, ANALYSIS_ID));

		await expect(
			authority.publishWorkflowFailure(
				payload,
				ANALYSIS_ID,
				'2026-08-17T18:00:03.000Z',
			),
		).resolves.toEqual({ kind: 'stale' });
	});

	test('publishes a safe Tracking failure without completing the analysis', async () => {
		const { authority, database } = await fixture();
		await authority.create(command());
		const payload = {
			kind: 'analysis-creation.v1' as const,
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			workflowId: ANALYSIS_ID,
			workflowSequence: 1,
			expectedStateVersion: 1,
		};
		await authority.beginPreparation(
			payload,
			ANALYSIS_ID,
			new Date('2026-08-17T18:00:01.000Z').toISOString(),
		);
		await authority.publishPreparationProgress(
			{ ...payload, expectedStateVersion: 2 },
			ANALYSIS_ID,
			20,
			new Date('2026-08-17T18:00:02.000Z').toISOString(),
		);
		await authority.publishTrackingStart(
			{ ...payload, expectedStateVersion: 3 },
			ANALYSIS_ID,
			3,
			new Date('2026-08-17T18:00:03.000Z').toISOString(),
		);
		const profile = inferenceProfileFixture();
		const profileDigest =
			'5abae405db4372b704fe5c0984d1d8a2ed02363a52fbeac5ea09b0f7ec7a6b58';
		await database.insert(inferenceProfileAuthority).values({
			profileDigest,
			contractVersion: profile.contractVersion,
			canonicalizationVersion: profile.canonicalizationVersion,
			configurationJson: JSON.stringify(profile),
			createdAt: NOW.toISOString(),
		});
		await database.insert(trackingRun).values({
			id: '99999999-9999-4999-8999-999999999999',
			analysisId: ANALYSIS_ID,
			ownerId: OWNER_ID,
			sequence: 1,
			workflowId: ANALYSIS_ID,
			profileDigest,
			inputDigest: 'b'.repeat(64),
			status: 'active',
			version: 1,
			createdAt: NOW.toISOString(),
			completedAt: null,
		});
		await expect(
			authority.publishTrackingState(
				OWNER_ID,
				ANALYSIS_ID,
				{
					runId: '99999999-9999-4999-8999-999999999999',
					lifecycle: 'running',
					stage: 'tracking',
					progress: 50,
					waitReason: null,
					safeFailureCode: null,
				},
				new Date('2026-08-17T18:00:04.000Z').toISOString(),
			),
		).resolves.toMatchObject({
			kind: 'published',
			analysis: { lifecycle: 'tracking', progress: 60 },
		});
		await database
			.update(trackingRun)
			.set({
				status: 'failed',
				safeFailureCode: 'TRACKING_PROVIDER_UNAVAILABLE',
			})
			.where(eq(trackingRun.id, '99999999-9999-4999-8999-999999999999'));
		await expect(
			authority.publishTrackingState(
				OWNER_ID,
				ANALYSIS_ID,
				{
					runId: '99999999-9999-4999-8999-999999999999',
					lifecycle: 'failed',
					stage: 'tracking',
					progress: 75,
					waitReason: null,
					safeFailureCode: 'TRACKING_PROVIDER_FAILED',
				},
				new Date('2026-08-17T18:00:04.000Z').toISOString(),
			),
		).resolves.toMatchObject({
			kind: 'published',
			analysis: { lifecycle: 'failed', status: 'failed', progress: 80 },
		});
		expect(await authority.get(OWNER_ID, ANALYSIS_ID)).toMatchObject({
			status: 'failed',
			safeFailureCode: 'TRACKING_PROVIDER_UNAVAILABLE',
			waitReason: null,
		});
		await expect(
			authority.publishTrackingState(
				OWNER_ID,
				ANALYSIS_ID,
				{
					runId: '99999999-9999-4999-8999-999999999999',
					lifecycle: 'failed',
					stage: 'tracking',
					progress: 90,
					waitReason: null,
					safeFailureCode: 'TRACKING_PROVIDER_UNAVAILABLE',
				},
				NOW.toISOString(),
			),
		).resolves.toEqual({ kind: 'stale' });
		await expect(
			authority.publishTrackingState(
				OWNER_ID,
				ANALYSIS_ID,
				{
					runId: '99999999-9999-4999-8999-999999999999',
					lifecycle: 'running',
					stage: 'tracking',
					progress: 90,
					waitReason: null,
					safeFailureCode: null,
				},
				new Date('2026-08-17T18:00:05.000Z').toISOString(),
			),
		).resolves.toEqual({ kind: 'stale' });
	});

	test('retries with fresh Workflow authority while preserving immutable input', async () => {
		const { authority, database, startProcessing } = await fixture();
		await authority.create(command());
		await expectCode(authority.retry(OWNER_ID, ANALYSIS_ID, 1), 'CONFLICT');
		const payload = {
			kind: 'analysis-creation.v1' as const,
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			workflowId: ANALYSIS_ID,
			workflowSequence: 1,
			expectedStateVersion: 1,
		};
		await authority.beginPreparation(
			payload,
			ANALYSIS_ID,
			new Date('2026-08-17T18:00:01.000Z').toISOString(),
		);
		await authority.publishPreparationProgress(
			{ ...payload, expectedStateVersion: 2 },
			ANALYSIS_ID,
			20,
			new Date('2026-08-17T18:00:02.000Z').toISOString(),
		);
		await authority.publishTrackingStart(
			{ ...payload, expectedStateVersion: 3 },
			ANALYSIS_ID,
			3,
			new Date('2026-08-17T18:00:03.000Z').toISOString(),
		);
		const before = await authority.get(OWNER_ID, ANALYSIS_ID);
		const profile = inferenceProfileFixture();
		const profileDigest =
			'5abae405db4372b704fe5c0984d1d8a2ed02363a52fbeac5ea09b0f7ec7a6b58';
		await database.insert(inferenceProfileAuthority).values({
			profileDigest,
			contractVersion: profile.contractVersion,
			canonicalizationVersion: profile.canonicalizationVersion,
			configurationJson: JSON.stringify(profile),
			createdAt: NOW.toISOString(),
		});
		await database.insert(trackingRun).values({
			id: '99999999-9999-4999-8999-999999999999',
			analysisId: ANALYSIS_ID,
			ownerId: OWNER_ID,
			sequence: 1,
			workflowId: ANALYSIS_ID,
			profileDigest,
			inputDigest: 'b'.repeat(64),
			status: 'active',
			version: 1,
			createdAt: NOW.toISOString(),
			completedAt: null,
		});
		await authority.publishTrackingState(
			OWNER_ID,
			ANALYSIS_ID,
			{
				runId: '99999999-9999-4999-8999-999999999999',
				lifecycle: 'failed',
				stage: 'tracking',
				progress: 21,
				waitReason: null,
				safeFailureCode: 'TRACKING_PROVIDER_FAILED',
			},
			new Date('2026-08-17T18:00:04.000Z').toISOString(),
		);

		await expect(
			authority.retry(OWNER_ID, ANALYSIS_ID, 5),
		).resolves.toMatchObject({
			retried: true,
			analysis: {
				id: before.id,
				requestId: before.requestId,
				raceVideoId: before.raceVideoId,
				raceWindow: before.raceWindow,
				subjectSeed: before.subjectSeed,
				approvedTrackMapVersionId: before.approvedTrackMapVersionId,
				lifecycle: 'preparation',
				status: 'queued',
				stage: 'preparation',
				progress: 0,
				stateVersion: 6,
			},
		});
		await expect(
			authority.publishTrackingState(
				OWNER_ID,
				ANALYSIS_ID,
				{
					runId: '99999999-9999-4999-8999-999999999999',
					lifecycle: 'running',
					stage: 'tracking',
					progress: 90,
					waitReason: null,
					safeFailureCode: null,
				},
				'2026-08-17T18:00:05.000Z',
			),
		).resolves.toEqual({ kind: 'stale' });
		const persisted = await database
			.select()
			.from(drivingAnalysis)
			.where(eq(drivingAnalysis.id, ANALYSIS_ID))
			.get();
		expect(persisted).toMatchObject({
			workflowId: RETRY_WORKFLOW_ID,
			workflowSequence: 2,
			requestId: before.requestId,
		});
		expect(
			await database
				.select()
				.from(trackingRun)
				.where(eq(trackingRun.id, '99999999-9999-4999-8999-999999999999'))
				.get(),
		).toMatchObject({ status: 'failed', version: 2 });
		expect(startProcessing).toHaveBeenLastCalledWith({
			kind: 'analysis-creation.v1',
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			workflowId: RETRY_WORKFLOW_ID,
			workflowSequence: 2,
			expectedStateVersion: 6,
		});
		await expect(
			authority.beginPreparation(
				payload,
				ANALYSIS_ID,
				new Date('2026-08-17T18:00:04.000Z').toISOString(),
			),
		).resolves.toEqual({ kind: 'stale' });
		await expect(
			authority.retry(OWNER_ID, ANALYSIS_ID, 6),
		).resolves.toMatchObject({ retried: false, analysis: { stateVersion: 6 } });
		await expectCode(
			authority.retry(OWNER_ID, ANALYSIS_ID, 0),
			'INVALID_INPUT',
		);
		await expectCode(authority.retry('user-1', ANALYSIS_ID, 6), 'NOT_FOUND');
		await expect(
			authority.retry(OWNER_ID, ANALYSIS_ID, 5),
		).resolves.toMatchObject({ retried: false, analysis: { stateVersion: 6 } });
	});

	test('retries completed analysis', async () => {
		const completed = await fixture();
		await completed.authority.create(command());
		const payload = {
			kind: 'analysis-creation.v1' as const,
			ownerId: OWNER_ID,
			analysisId: ANALYSIS_ID,
			workflowId: ANALYSIS_ID,
			workflowSequence: 1,
			expectedStateVersion: 1,
		};
		await completed.authority.beginPreparation(
			payload,
			ANALYSIS_ID,
			'2026-08-17T18:00:01.000Z',
		);
		await completed.database
			.update(drivingAnalysis)
			.set({
				status: 'completed',
				stage: 'finalization',
				progress: 100,
				stateVersion: 3,
				updatedAt: '2026-08-17T18:00:02.000Z',
			})
			.where(eq(drivingAnalysis.id, ANALYSIS_ID));
		await expect(
			completed.authority.retry(OWNER_ID, ANALYSIS_ID, 3),
		).resolves.toMatchObject({
			retried: true,
			analysis: { status: 'queued', progress: 0, stateVersion: 4 },
		});
	});

	test('allows new analyses when more than three analyses are active', async () => {
		const { authority, database, binding } = await fixture();
		await authority.create(command());
		const persisted = await database.select().from(drivingAnalysis).get();
		if (!persisted) throw new Error('Driving-analysis fixture was not created');
		for (const suffix of ['1', '2', '3'])
			await database.insert(drivingAnalysis).values({
				...persisted,
				id: `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${suffix}`,
				requestId: `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb${suffix}`,
				workflowId: `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${suffix}`,
			});
		const nextAuthority = new DrivingAnalysisAuthority(binding, {
			clock: () => NOW,
			id: () => 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
			startProcessing: vi.fn(async () => undefined),
			verifySubjectFrame: vi.fn(async () => undefined),
		});
		await expect(
			nextAuthority.create({
				...command(),
				input: {
					...input(),
					requestId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
				},
			}),
		).resolves.toMatchObject({ created: true, analysis: { status: 'queued' } });
		expect(await database.select().from(drivingAnalysis)).toHaveLength(5);
	});

	test('rate-limits new commands while exact replays remain available', async () => {
		const { authority, database } = await fixture();
		await database.insert(authRateLimit).values({
			key: `driving-analysis:${OWNER_ID}`,
			windowStartedAt: NOW.getTime(),
			count: 20,
		});
		await expectCode(authority.create(command()), 'RATE_LIMITED');
		await database
			.update(authRateLimit)
			.set({ windowStartedAt: NOW.getTime() - 3_600_001 })
			.run();
		const created = await authority.create(command());
		await expect(authority.create(command())).resolves.toEqual({
			analysis: created.analysis,
			created: false,
		});
	});

	test('fails closed when the rate-limit permit cannot be persisted', async () => {
		const { authority } = await fixture();
		if (!sqlite) throw new Error('SQLite fixture unavailable');
		sqlite.exec(`
			CREATE TRIGGER ignore_driving_analysis_permit
			BEFORE INSERT ON auth_rate_limit
			WHEN NEW.key = 'driving-analysis:${OWNER_ID}'
			BEGIN SELECT RAISE(IGNORE); END;
		`);
		await expectCode(authority.create(command()), 'RATE_LIMITED');
	});

	test('returns stale when authority disappears during a fenced transition', async () => {
		const { authority } = await fixture();
		await authority.create(command());
		if (!sqlite) throw new Error('SQLite fixture unavailable');
		sqlite.exec(`
			CREATE TRIGGER remove_driving_analysis_during_transition
			BEFORE UPDATE ON driving_analysis
			BEGIN
				DELETE FROM driving_analysis WHERE id = OLD.id;
				SELECT RAISE(IGNORE);
			END;
		`);
		await expect(
			authority.beginPreparation(
				{
					kind: 'analysis-creation.v1',
					ownerId: OWNER_ID,
					analysisId: ANALYSIS_ID,
					workflowId: ANALYSIS_ID,
					workflowSequence: 1,
					expectedStateVersion: 1,
				},
				ANALYSIS_ID,
				'2026-08-17T18:00:01.000Z',
			),
		).resolves.toEqual({ kind: 'stale' });
	});

	test('blocks source deletion while active and permits it after completion', async () => {
		const { authority, database, binding } = await fixture();
		await authority.create(command());
		await seedPreparedAnalysis(binding);
		if (!sqlite) throw new Error('SQLite fixture unavailable');
		const validation = new RaceVideoValidationAuthority(sqlite.database);
		const r2 = new MockR2Controller();
		const recording = await database
			.select({ objectKey: raceVideo.objectKey })
			.from(raceVideo)
			.get();
		if (!recording) throw new Error('Race recording fixture unavailable');
		r2.seed(recording.objectKey, new Uint8Array([1, 2, 3]));
		const recordings = new RaceRecordingAuthority(sqlite.database, r2.bucket);
		expect(await validation.hasActiveAnalysis(RACE_VIDEO_ID)).toBe(true);
		vi.spyOn(
			RaceVideoValidationAuthority.prototype,
			'hasActiveAnalysis',
		).mockResolvedValueOnce(false);
		await expect(
			recordings.remove({ ownerId: OWNER_ID, recordingId: RACE_VIDEO_ID }),
		).rejects.toMatchObject({ code: 'CONFLICT' });
		expect(r2.objects.size).toBe(1);
		await authority.beginPreparation(
			{
				kind: 'analysis-creation.v1',
				ownerId: OWNER_ID,
				analysisId: ANALYSIS_ID,
				workflowId: ANALYSIS_ID,
				workflowSequence: 1,
				expectedStateVersion: 1,
			},
			ANALYSIS_ID,
			new Date('2026-08-17T18:00:01.000Z').toISOString(),
		);
		await database
			.update(drivingAnalysis)
			.set({
				status: 'completed',
				stage: 'finalization',
				progress: 100,
				stateVersion: 3,
				updatedAt: '2026-08-17T18:00:02.000Z',
			})
			.run();
		await database
			.update(trackingRun)
			.set({ status: 'completed', version: 2, completedAt: NOW.toISOString() })
			.where(eq(trackingRun.id, RETRY_WORKFLOW_ID));
		expect(await validation.hasActiveAnalysis(RACE_VIDEO_ID)).toBe(false);
		const lifecycle = createAnalysisLifecycle({
			binding,
			bucket: r2.bucket,
			startCancellation: async () => undefined,
		});
		expect(await lifecycle.get(OWNER_ID, ANALYSIS_ID)).toMatchObject({
			canRetry: true,
			failure: null,
		});
		await recordings.remove({ ownerId: OWNER_ID, recordingId: RACE_VIDEO_ID });
		expect(r2.objects.size).toBe(0);
		expect(await database.select().from(raceVideo)).toEqual([]);
		expect(await database.select().from(trackingRunInput)).toHaveLength(1);
		expect(await lifecycle.get(OWNER_ID, ANALYSIS_ID)).toMatchObject({
			canRetry: false,
			failure: { code: 'SOURCE_UNAVAILABLE', retryable: false },
		});
		await expect(
			authority.retry(OWNER_ID, ANALYSIS_ID, 3),
		).rejects.toMatchObject({ code: 'SOURCE_UNAVAILABLE' });
	});

	test('rejects invalid, unavailable, and cross-owner immutable inputs', async () => {
		const { authority, database } = await fixture();
		await expectCode(
			authority.create({ ...command(), input: {} }),
			'INVALID_INPUT',
		);
		await expectCode(
			authority.create({
				...command(),
				input: {
					...input(),
					raceWindow: { startTimestampMs: 0, endTimestampMs: 900_001 },
				},
			}),
			'INVALID_INPUT',
		);
		await expectCode(
			authority.create({
				...command(),
				input: {
					...input(),
					raceWindow: { startTimestampMs: 900_000, endTimestampMs: 1_200_001 },
					subjectSeed: { ...input().subjectSeed, timestampMs: 900_000 },
				},
			}),
			'INVALID_INPUT',
		);
		await expectCode(
			authority.create({ ...command(), carId: 'missing-car' }),
			'NOT_FOUND',
		);
		await expectCode(
			authority.create({
				...command(),
				input: {
					...input(),
					raceVideoId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
				},
			}),
			'NOT_FOUND',
		);
		await database.delete(raceVideoValidation).run();
		await expectCode(authority.create(command()), 'CONFLICT');
		await seedReadyInputAfterValidationDeletion(database);
		await database
			.update(trackLayout)
			.set({
				status: 'retired',
				retiredAt: NOW.toISOString(),
				updatedAt: NOW.toISOString(),
			})
			.run();
		await expectCode(authority.create(command()), 'CONFLICT');
		await expectCode(authority.get('another-owner', ANALYSIS_ID), 'NOT_FOUND');
	});

	test('rejects creating an analysis with a retired map version', async () => {
		const { authority, database } = await fixture();
		await database
			.update(trackMapVersion)
			.set({
				status: 'retired',
				stateVersion: 3,
				retiredAt: NOW.toISOString(),
			})
			.where(eq(trackMapVersion.id, MAP_VERSION_ID));
		await expectCode(authority.create(command()), 'CONFLICT');
	});

	test('uses defaults, surfaces Workflow outage, and rejects generated identity collision', async () => {
		const { authority } = await fixture();
		await authority.create(command());
		await expectCode(
			authority.create({
				...command(),
				input: {
					...input(),
					requestId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
				},
			}),
			'CONFLICT',
		);
		if (!sqlite) throw new Error('SQLite fixture unavailable');
		const unavailable = new DrivingAnalysisAuthority(sqlite.database, {
			verifySubjectFrame: async () => undefined,
			id: () => 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
			startProcessing: async () => {
				throw new Error('workflow down');
			},
		});
		await expectCode(
			unavailable.create({
				...command(),
				input: {
					...input(),
					requestId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
				},
			}),
			'WORKFLOW_UNAVAILABLE',
		);
		await expectCode(
			new DrivingAnalysisAuthority(sqlite.database).create({
				...command(),
				input: {
					...input(),
					requestId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
				},
			}),
			'SOURCE_UNAVAILABLE',
		);
		const defaults = new DrivingAnalysisAuthority(sqlite.database, {
			verifySubjectFrame: async () => undefined,
		});
		const created = await defaults.create({
			...command(),
			input: {
				...input(),
				requestId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
			},
		});
		expect(created.analysis.id).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
		expect(created.analysis.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
	});
});

describe('verified source-frame selection', () => {
	test.each(['deleting', 'deleted'] as const)(
		'does not create after the verified source is %s',
		async (state) => {
			const value = await fixture();
			value.verifySubjectFrame.mockImplementation(async () => {
				if (state === 'deleted')
					await value.database
						.delete(raceVideo)
						.where(eq(raceVideo.id, RACE_VIDEO_ID));
				else
					await value.database
						.update(raceVideo)
						.set({ status: 'deleting' })
						.where(eq(raceVideo.id, RACE_VIDEO_ID));
			});
			await expect(value.authority.create(command())).rejects.toMatchObject({
				code: 'CONFLICT',
			});
			expect(await value.database.select().from(drivingAnalysis)).toEqual([]);
			expect(value.startProcessing).not.toHaveBeenCalled();
		},
	);
	const frame: SourceFrameResult = {
		contractVersion: 'source-frame.v1',
		frameIndex: 2,
		timestampMs: 200,
		sourceChecksumSha256: 'a'.repeat(64),
		imageBase64: null,
	};
	const setup = async () => {
		const value = await fixture();
		const select = vi.fn(async () => ({ ...frame }));
		return {
			...value,
			select,
			frames: new SubjectFrames(value.binding, select),
		};
	};
	test('selects actual source facts and serves a checksum-bound private still', async () => {
		const value = await setup();
		const getByName = vi.fn(() => ({ selectSubjectFrame: value.select }));
		const app = new Hono<AppEnv>();
		app.use('*', async (c, next) => {
			c.set('userId', OWNER_ID);
			await next();
		});
		app.route('/', createSubjectFrameRoutes());
		const env = {
			DB: value.binding,
			RACE_VIDEO_MEDIA_CONTAINER: { getByName },
		} as unknown as Env;
		const response = await app.request(
			`/race-videos/${RACE_VIDEO_ID}/subject-frame?timestampMs=125`,
			{},
			env,
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			frame: { contentUrl: string; frameIndex: number; timestampMs: number };
		};
		expect(body.frame).toMatchObject({ frameIndex: 2, timestampMs: 200 });
		expect(JSON.stringify(body)).not.toContain('race-recordings/');
		value.select.mockResolvedValue({ ...frame, imageBase64: '/9j/2Q==' });
		const image = await app.request(
			body.frame.contentUrl.replace('/api/v1', ''),
			{},
			env,
		);
		expect(image.status).toBe(200);
		expect(image.headers.get('cache-control')).toBe('private, no-store');
		expect(new Uint8Array(await image.arrayBuffer())).toEqual(
			new Uint8Array([255, 216, 255, 217]),
		);
		await expect(
			value.frames.select(
				'other',
				RACE_VIDEO_ID,
				{ kind: 'frame', frameIndex: 2 },
				true,
			),
		).rejects.toMatchObject({ code: 'NOT_FOUND' });
	});
	test('verifies the pair before immutable creation and rejects a plausible CFR mismatch', async () => {
		const value = await setup();
		const authority = defaultAppDependencies.drivingAnalysisAuthority({
			DB: value.binding,
			RACE_VIDEO_MEDIA_CONTAINER: {
				getByName: () => ({ selectSubjectFrame: value.select }),
			},
			DRIVING_ANALYSIS_WORKFLOW: {
				createBatch: async () => [],
				get: async () => ({ status: async () => ({ status: 'queued' }) }),
			},
		} as unknown as Env);
		await expect(
			authority.create({
				...command(),
				input: {
					...input(),
					raceWindow: { startTimestampMs: 0, endTimestampMs: 1000 },
					subjectSeed: {
						...input().subjectSeed,
						frameIndex: 2,
						timestampMs: 125,
					},
				},
			}),
		).rejects.toMatchObject({ code: 'INVALID_INPUT' });
		expect(await value.database.select().from(drivingAnalysis)).toEqual([]);
		await expect(
			authority.create({
				...command(),
				input: {
					...input(),
					raceWindow: { startTimestampMs: 0, endTimestampMs: 1000 },
					subjectSeed: {
						...input().subjectSeed,
						frameIndex: 2,
						timestampMs: 200,
					},
				},
			}),
		).resolves.toMatchObject({ created: true });
	});
});

const seedReadyInputAfterValidationDeletion = async (
	database: ReturnType<typeof drizzle>,
) => {
	const timestamp = NOW.toISOString();
	await database.insert(raceVideoValidation).values({
		raceVideoId: RACE_VIDEO_ID,
		validationId: '88888888-8888-4888-8888-888888888888',
		status: 'ready',
		stateVersion: 2,
		byteCount: 1024,
		durationMs: 1_200_000,
		width: 1920,
		height: 1080,
		videoCodec: 'h264',
		audioCodecsJson: '[]',
		containerFormatsJson: '["mov"]',
		decodedFrameCount: 36_000,
		averageFrameRateNumerator: 30,
		averageFrameRateDenominator: 1,
		timeBaseNumerator: 1,
		timeBaseDenominator: 90_000,
		sampleAspectRatioNumerator: 1,
		sampleAspectRatioDenominator: 1,
		displayAspectRatioNumerator: 16,
		displayAspectRatioDenominator: 9,
		startTimeMs: 0,
		checksumSha256: 'a'.repeat(64),
		startedAt: timestamp,
		updatedAt: timestamp,
		completedAt: timestamp,
	});
};
