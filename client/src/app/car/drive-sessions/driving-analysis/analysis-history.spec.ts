import { provideHttpClient } from '@angular/common/http';
import {
	HttpTestingController,
	provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter, withComponentInputBinding } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { describe, expect, it } from 'vitest';
import { DRIVE_SESSIONS_ROUTES } from '../drive-sessions.routes';
import { AnalysisHistory } from './analysis-history';
import { analysis } from './driving-analysis.testing';

describe('Saved analysis history', () => {
	it('pages through a session, links to results, and recovers from an invalid page', async () => {
		TestBed.configureTestingModule({
			providers: [
				provideHttpClient(),
				provideHttpClientTesting(),
				provideRouter(
					[
						{
							path: 'garage/:carId/drive-sessions',
							children: DRIVE_SESSIONS_ROUTES,
						},
					],
					withComponentInputBinding(),
				),
			],
		});
		const http = TestBed.inject(HttpTestingController);
		const harness = await RouterTestingHarness.create();
		await harness.navigateByUrl(
			'/garage/car-1/drive-sessions/history/drive%2Fone',
			AnalysisHistory,
		);
		const root = harness.routeNativeElement;
		if (!root) throw new Error('Analysis history route did not render');
		const button = (label: string) => {
			const element = Array.from(root.querySelectorAll('button')).find(
				(candidate) => candidate.textContent.trim() === label,
			);
			if (!element) throw new Error(`Missing button: ${label}`);
			return element;
		};
		const url = '/api/v1/cars/car-1/drives/drive%2Fone/driving-analyses';
		const first = http.expectOne(url);
		expect(first.request.withCredentials).toBe(true);
		expect(root.querySelector('[role="status"]')?.textContent).toContain(
			'Loading',
		);
		first.flush({ drivingAnalyses: [analysis], nextCursor: 'previous' });
		await harness.fixture.whenStable();
		harness.detectChanges();
		expect(root.querySelector('li a')?.getAttribute('href')).toBe(
			'/garage/car-1/drive-sessions/analysis/analysis-1',
		);
		expect(root.querySelector('li')?.textContent).toContain('Queued');
		button('Older analyses').click();
		TestBed.tick();
		http
			.expectOne(`${url}?cursor=previous`)
			.flush({ drivingAnalyses: [], nextCursor: null });
		await harness.fixture.whenStable();
		harness.detectChanges();
		expect(root.textContent).toContain('No retained analyses');
		button('Newest analyses').click();
		TestBed.tick();
		http.expectOne(url).flush({ invalid: true });
		await harness.fixture.whenStable();
		harness.detectChanges();
		expect(root.querySelector('[role="alert"]')?.textContent).toContain(
			'could not be loaded',
		);
		button('Refresh analyses').click();
		TestBed.tick();
		http
			.expectOne(url)
			.flush({ drivingAnalyses: [analysis], nextCursor: null });
		await harness.fixture.whenStable();
		harness.detectChanges();
		expect(root.querySelector('li a')?.textContent).toContain('subject-1');
		http.verify();
	});
});
