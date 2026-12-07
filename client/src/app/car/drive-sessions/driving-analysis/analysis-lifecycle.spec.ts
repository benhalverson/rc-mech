import {
	type HttpInterceptorFn,
	HttpResponse,
	provideHttpClient,
	withInterceptors,
} from '@angular/common/http';
import {
	HttpTestingController,
	provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	type AnalysisLifecycle,
	AnalysisLifecycleGateway,
} from './analysis-lifecycle-gateway';
import { CornerReview } from './corner-review';
import { CornerReviewStore } from './corner-review-store';
import { analysis, serveAnalysisDetail } from './driving-analysis.testing';
import { DrivingAnalysisRequestIdentityCapability } from './driving-analysis-request-identity';

const state = (status: AnalysisLifecycle['status']): AnalysisLifecycle => ({
	analysisId: 'analysis-1',
	stateVersion: 1,
	status,
	permanent: status === 'deleted',
	canCancel: status === 'running',
	canRetry: status === 'completed',
	failure:
		status === 'failed'
			? { code: 'PROCESSING_REJECTED', retryable: false }
			: null,
});

const serveCornerEvidence: HttpInterceptorFn = (request, next) => {
	if (request.url === '/api/v1/driving-analyses/analysis-1/clips')
		return of(new HttpResponse({ body: { clips: [] } }));
	if (request.url === '/api/v1/driving-analyses/analysis-1/evidence')
		return of(
			new HttpResponse({
				body: {
					evidence: {
						analysisId: analysis.id,
						carId: analysis.carId,
						driveSessionId: analysis.driveSessionId,
						stateVersion: 1,
						status: 'running',
						runId: null,
						trackMapVersionId: 'map-1',
						tieToleranceMs: null,
						corners: [],
					},
				},
			}),
		);
	return next(request);
};

describe('Analysis lifecycle controls', () => {
	let http: HttpTestingController;
	beforeEach(() => {
		TestBed.configureTestingModule({
			providers: [
				provideHttpClient(
					withInterceptors([serveAnalysisDetail, serveCornerEvidence]),
				),
				provideHttpClientTesting(),
				provideRouter([]),
				CornerReviewStore,
				AnalysisLifecycleGateway,
				DrivingAnalysisRequestIdentityCapability,
			],
		});
		http = TestBed.inject(HttpTestingController);
	});
	afterEach(() => {
		try {
			http.verify();
		} finally {
			TestBed.resetTestingModule();
		}
	});
	const flushReads = (lifecycle: AnalysisLifecycle) => {
		TestBed.tick();
		for (const request of http.match((request) =>
			request.url.endsWith('/lifecycle'),
		))
			request.flush({ lifecycle });
	};
	it('polls the current analysis, backs off in a hidden tab, and stops after completion', async () => {
		vi.useFakeTimers();
		try {
			const store = TestBed.inject(CornerReviewStore);
			const detailReload = vi.spyOn(store.correctionAnalysisResource, 'reload');
			const lifecycleUrl = '/api/v1/driving-analyses/analysis-1/lifecycle';
			store.visibility.hidden.set(false);
			store.selectAnalysis({ analysisId: analysis.id });
			TestBed.tick();
			const initial = http.expectOne(lifecycleUrl);
			await vi.advanceTimersByTimeAsync(3_000);
			http.expectNone(lifecycleUrl);
			expect(detailReload).not.toHaveBeenCalled();
			initial.flush({ lifecycle: state('queued') });
			await vi.advanceTimersByTimeAsync(3_000);
			TestBed.tick();
			http.expectOne(lifecycleUrl).flush({ lifecycle: state('running') });
			expect(detailReload).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(0);

			store.visibility.hidden.set(true);
			TestBed.tick();
			detailReload.mockClear();
			await vi.advanceTimersByTimeAsync(29_999);
			http.expectNone(lifecycleUrl);
			await vi.advanceTimersByTimeAsync(1);
			TestBed.tick();
			http.expectOne(lifecycleUrl).flush({ lifecycle: state('completed') });
			expect(detailReload).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(0);
			detailReload.mockClear();
			await vi.advanceTimersByTimeAsync(30_000);
			TestBed.tick();
			http.expectNone(lifecycleUrl);
			expect(detailReload).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});
	it('reports lifecycle read failures safely and recovers through Refresh', async () => {
		const fixture = TestBed.createComponent(CornerReview);
		fixture.componentRef.setInput('analysisId', 'analysis-1');
		fixture.detectChanges();
		TestBed.tick();
		http
			.expectOne('/api/v1/driving-analyses/analysis-1/lifecycle')
			.flush(
				{ error: 'private provider diagnostics' },
				{ status: 503, statusText: 'Unavailable' },
			);
		flushReads(state('running'));
		await fixture.whenStable();
		fixture.detectChanges();
		const root: HTMLElement = fixture.nativeElement;
		expect(root.textContent).toContain('Analysis controls could not be loaded');
		expect(root.textContent).not.toContain('private provider');
		Array.from(root.querySelectorAll('button'))
			.find((button) => button.textContent?.trim() === 'Refresh evidence')
			?.click();
		flushReads(state('running'));
		await fixture.whenStable();
		fixture.detectChanges();
		expect(root.textContent).not.toContain(
			'Analysis controls could not be loaded',
		);
		expect(root.textContent).toContain('Cancel analysis');
	});
	it('cancels, replays failed retry commands, and confirms permanent deletion', async () => {
		const store = TestBed.inject(CornerReviewStore);
		const retryId = vi.spyOn(
			TestBed.inject(DrivingAnalysisRequestIdentityCapability),
			'retryId',
		);
		store.changeLifecycle({ action: 'cancel' });
		const fixture = TestBed.createComponent(CornerReview);
		fixture.componentRef.setInput('analysisId', 'analysis-1');
		fixture.detectChanges();
		flushReads(state('running'));
		await fixture.whenStable();
		fixture.detectChanges();
		const root: HTMLElement = fixture.nativeElement;
		const click = (label: string) => {
			const button = Array.from(root.querySelectorAll('button')).find(
				(element) => element.textContent?.trim() === label,
			);
			expect(button).toBeDefined();
			button?.click();
			fixture.detectChanges();
		};
		click('Cancel analysis');
		expect(retryId).not.toHaveBeenCalled();
		store.changeLifecycle({ action: 'cancel' });
		const cancel = http.expectOne('/api/v1/driving-analyses/analysis-1/cancel');
		expect(cancel.request.body).toEqual({ expectedStateVersion: 1 });
		cancel.flush({ drivingAnalysis: analysis });
		flushReads(state('completed'));
		await fixture.whenStable();
		fixture.detectChanges();
		click('Retry as a new run');
		const first = http.expectOne('/api/v1/driving-analyses/analysis-1/retry');
		expect(retryId).toHaveBeenCalledOnce();
		const commandId = first.request.body.commandId;
		expect(commandId).toMatch(/^[0-9a-f-]{36}$/);
		first.flush({}, { status: 503, statusText: 'Unavailable' });
		fixture.detectChanges();
		expect(root.textContent).toContain('could not be completed');
		click('Retry as a new run');
		const second = http.expectOne('/api/v1/driving-analyses/analysis-1/retry');
		expect(second.request.body.commandId).toBe(commandId);
		second.flush({ drivingAnalysis: analysis });
		flushReads(state('cancelled'));
		await fixture.whenStable();
		fixture.detectChanges();
		click('Delete analysis');
		expect(root.textContent).toContain('Your source Race recording is kept');
		click('Keep analysis');
		expect(root.textContent).not.toContain('Confirm deletion');
		click('Delete analysis');
		click('Confirm deletion');
		expect(retryId).toHaveBeenCalledTimes(2);
		const deletion = http.expectOne('/api/v1/driving-analyses/analysis-1');
		expect(deletion.request.method).toBe('DELETE');
		expect(deletion.request.withCredentials).toBe(true);
		deletion.flush({ lifecycle: state('deleting') });
		flushReads(state('deleting'));
		await fixture.whenStable();
		fixture.detectChanges();
		expect(root.textContent).toContain('cleanup will retry automatically');
		expect(store.review()).toBeNull();
		store.refresh();
		flushReads(state('deleted'));
		await fixture.whenStable();
		fixture.detectChanges();
		expect(root.textContent).toContain('permanently deleted');
		expect(store.review()).toBeNull();
	});
	it('shows safe terminal and retryable lifecycle failures', async () => {
		const fixture = TestBed.createComponent(CornerReview);
		fixture.componentRef.setInput('analysisId', 'analysis-1');
		fixture.detectChanges();
		flushReads(state('failed'));
		await fixture.whenStable();
		fixture.detectChanges();
		const root: HTMLElement = fixture.nativeElement;
		expect(root.textContent).toContain('cannot be retried');
		TestBed.inject(CornerReviewStore).refresh();
		flushReads({
			...state('failed'),
			failure: { code: 'PROCESSING_UNAVAILABLE', retryable: true },
		});
		await fixture.whenStable();
		fixture.detectChanges();
		expect(root.textContent).toContain('temporarily unavailable');
	});
});
