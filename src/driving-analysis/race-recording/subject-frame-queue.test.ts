import { expect, test, vi } from 'vitest';
import type {
	SourceFrameCommand,
	SourceFrameResult,
} from './subject-frame-contracts';
import { SubjectFrameQueue } from './subject-frame-queue';

const source = {
	objectKey: `race-recordings/${Array(3).fill('11111111-1111-4111-8111-111111111111').join('/')}`,
	byteCount: 4,
	checksumSha256: 'a'.repeat(64),
};

const command = (
	frameIndex: number,
	includeImage = true,
): SourceFrameCommand => ({
	source,
	selection: { kind: 'frame', frameIndex },
	includeImage,
});

const result = (imageBase64: string | null): SourceFrameResult => ({
	contractVersion: 'source-frame.v1',
	frameIndex: 0,
	timestampMs: 0,
	sourceChecksumSha256: source.checksumSha256,
	imageBase64,
});

test('shares an image decode with pending and cached metadata requests until expiry', async () => {
	let now = 0;
	const load = vi.fn(async () => result('AQID'));
	const queue = new SubjectFrameQueue(load, () => now);
	const image = queue.select(command(0));
	const metadata = queue.select(command(0, false));
	expect(await image).toEqual(result('AQID'));
	expect(await metadata).toEqual(result(null));
	expect(await queue.select(command(0, false))).toEqual(result(null));
	expect(load).toHaveBeenCalledTimes(1);
	now += 120_000;
	await queue.select(command(0));
	expect(load).toHaveBeenCalledTimes(2);
});

test('bounds pending decodes and continues in order after failure', async () => {
	let failDecode!: (reason: Error) => void;
	const gate = new Promise<SourceFrameResult>((_resolve, reject) => {
		failDecode = reject;
	});
	const load = vi.fn(async (_command: SourceFrameCommand) => result(null));
	load.mockReturnValueOnce(gate);
	const queue = new SubjectFrameQueue(load);
	const first = queue.select(command(0, false));
	const later = [1, 2, 3].map((i) => queue.select(command(i, false)));
	await expect(queue.select(command(4))).rejects.toThrow('SUBJECT_FRAME_BUSY');
	expect(load).toHaveBeenCalledTimes(1);
	const failed = expect(first).rejects.toThrow('decode failed');
	failDecode(new Error('decode failed'));
	await failed;
	await Promise.all(later);
	await queue.select(command(0, false));
	expect(load.mock.calls.map(([request]) => request.selection)).toEqual(
		[0, 1, 2, 3, 0].map((frameIndex) => ({ kind: 'frame', frameIndex })),
	);
});

test('evicts the least recently used frame when the entry limit is reached', async () => {
	const load = vi.fn(async () => result('AQID'));
	const queue = new SubjectFrameQueue(load);
	for (let index = 0; index < 8; index++) await queue.select(command(index));
	await queue.select(command(0));
	await queue.select(command(8));
	await queue.select(command(0));
	expect(load).toHaveBeenCalledTimes(9);
	await queue.select(command(1));
	expect(load).toHaveBeenCalledTimes(10);
});

test('evicts on byte pressure and decodes oversized images on every request', async () => {
	const load = vi.fn(async () => result('A'.repeat(1_100_000)));
	const queue = new SubjectFrameQueue(load);
	await queue.select(command(0));
	await queue.select(command(1));
	await queue.select(command(0));
	expect(load).toHaveBeenCalledTimes(3);
	load.mockResolvedValue(result('A'.repeat(2_100_000)));
	await queue.select(command(2));
	await queue.select(command(2));
	expect(load).toHaveBeenCalledTimes(5);
});
