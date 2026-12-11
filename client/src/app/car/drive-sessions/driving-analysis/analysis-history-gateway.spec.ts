import { provideHttpClient } from '@angular/common/http';
import {
	HttpTestingController,
	provideHttpClientTesting,
} from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { expect, it } from 'vitest';
import {
	AnalysisHistoryGateway,
	type HistorySelection,
} from './analysis-history-gateway';

it('waits for both route identifiers before requesting analysis history', () => {
	TestBed.configureTestingModule({
		providers: [
			provideHttpClient(),
			provideHttpClientTesting(),
			AnalysisHistoryGateway,
		],
	});
	const selection = signal<HistorySelection>({
		carId: '',
		driveSessionId: '',
		cursor: null,
	});
	const history = TestBed.runInInjectionContext(() =>
		TestBed.inject(AnalysisHistoryGateway).read(selection),
	);
	TestBed.tick();
	expect(history.status()).toBe('idle');
	selection.set({ carId: 'car/one', driveSessionId: '', cursor: null });
	TestBed.tick();
	expect(history.status()).toBe('idle');
	const http = TestBed.inject(HttpTestingController);
	http.expectNone(() => true);
	selection.set({
		carId: 'car/one',
		driveSessionId: 'drive 1',
		cursor: 'older',
	});
	TestBed.tick();
	const request = http.expectOne(
		'/api/v1/cars/car%2Fone/drives/drive%201/driving-analyses?cursor=older',
	);
	expect(request.request.method).toBe('GET');
	request.flush({ drivingAnalyses: [], nextCursor: null });
	http.verify();
});
