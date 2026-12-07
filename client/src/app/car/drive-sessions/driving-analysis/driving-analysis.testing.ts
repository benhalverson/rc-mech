import { type HttpInterceptorFn, HttpResponse } from '@angular/common/http';
import { of } from 'rxjs';
import type { DrivingAnalysis } from './driving-analysis.models';

export const analysis: DrivingAnalysis = {
	id: 'analysis-1',
	requestId: 'request-1',
	carId: 'car-1',
	driveSessionId: 'drive-1',
	raceVideoId: 'video-1',
	raceWindow: { startTimestampMs: 0, endTimestampMs: 1000 },
	approvedTrackMapVersionId: 'map-1',
	subjectSeed: {
		timestampMs: 0,
		frameIndex: 0,
		identity: 'subject-1',
		box: { x: 0, y: 0, width: 0.1, height: 0.1 },
	},
	sourceLayout: {
		version: 'fixed-track-view.v1',
		digest: 'a'.repeat(64),
		width: 320,
		height: 180,
		trackView: { x: 0, y: 1 / 3, width: 1, height: 2 / 3 },
	},
	lifecycle: 'preparation',
	status: 'queued',
	stage: 'preparation',
	progress: 0,
	stateVersion: 1,
	createdAt: '2026-08-17T18:00:00.000Z',
	updatedAt: '2026-08-17T18:00:00.000Z',
};

export const serveAnalysisDetail: HttpInterceptorFn = (request, next) =>
	request.method === 'GET' &&
	request.url === `/api/v1/driving-analyses/${analysis.id}`
		? of(new HttpResponse({ body: { drivingAnalysis: analysis } }))
		: next(request);
