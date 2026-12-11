import { type Signal, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { expect, it, vi } from 'vitest';
import {
	AnalysisHistoryGateway,
	type HistorySelection,
} from './analysis-history-gateway';
import { AnalysisHistoryStore } from './analysis-history-store';
import { analysis } from './driving-analysis.testing';

it('preserves the selected page on repeat selection and restarts history when the session changes', () => {
	const hasValue = signal(false);
	const isLoading = signal(false);
	const read = vi.fn((_selection: Signal<HistorySelection>) => ({
		hasValue,
		isLoading,
		value: () => ({ drivingAnalyses: [analysis], nextCursor: 'next-page' }),
		error: () => undefined,
	}));
	TestBed.configureTestingModule({
		providers: [
			AnalysisHistoryStore,
			{ provide: AnalysisHistoryGateway, useValue: { read } },
		],
	});
	const store = TestBed.inject(AnalysisHistoryStore);
	const current = read.mock.calls[0][0];
	const selection = { carId: 'car-1', driveSessionId: 'drive-1' };
	expect(current()).toEqual({ carId: '', driveSessionId: '', cursor: null });
	expect(store.analyses()).toEqual([]);
	store.select(selection);
	store.older();
	expect(store.cursor()).toBeNull();
	hasValue.set(true);
	isLoading.set(true);
	store.older();
	expect(store.cursor()).toBeNull();
	isLoading.set(false);
	store.older();
	store.select(selection);
	expect(current()).toEqual({ ...selection, cursor: 'next-page' });
	store.select({ ...selection, driveSessionId: 'drive-2' });
	expect(current()).toEqual({
		...selection,
		driveSessionId: 'drive-2',
		cursor: null,
	});
});
