import { log } from '../logger.js';

/*
A publishing webhook can arrive more than once for the same publishing event. The
sender retries a delivery that failed or timed out, and the earlier attempt may still be
running when the retry arrives. The publishing handler records in accessify how far it
got with each event, and a repeated delivery skips whatever is already done. Otherwise
every delivery would clone its own Marketo program. A failed attempt releases its claim,
so the next delivery tries again. Once a program has been cloned for an event, its id is
recorded on the marker, and a later attempt fills in that program rather than cloning
another.

Markers are written with a plain PUT, which succeeds even when the key already exists,
so two deliveries of one event arriving at the same moment could both claim it. The
guard relies on a retry arriving after the first attempt has written its claim.
*/

export const MARKER_STATUS = Object.freeze({
  IN_PROGRESS: 'in_progress',
  // CREATED: the Marketo program exists, but CMP may not have been told yet. The marker
  // also holds publicUrl, the email preview URL, so a later delivery can report it.
  CREATED: 'created',
  DONE: 'done',
  FAILED: 'failed',
});

// An in-progress marker older than this is treated as left behind by a run that stopped
// without finishing, for example if its container was shut down mid-request. A delivery
// of the same event that arrives after this window is then allowed to publish.
const ABANDONED_AFTER_MS = 10 * 60 * 1000;

// Every retry of a publish arrives at most about 90 minutes after the first delivery, and
// a marker has to outlive them. Otherwise a late retry finds no marker and publishes
// again. A manual republish carries the same event id, so after a successful publish it
// is acknowledged without publishing until the marker expires.
const MARKER_LIFETIME_SECONDS = 24 * 60 * 60;

// The id comes from the webhook payload and becomes part of the storage URL path, so only
// plain tokens are used. Otherwise an id such as "x/../_config" would resolve to, and
// overwrite, another of the app's stored values.
const USABLE_PUBLISHING_EVENT_ID = /^[\w-]{1,64}$/;

export function isUsablePublishingEventId(publishingEventId) {
  return typeof publishingEventId === 'string' && USABLE_PUBLISHING_EVENT_ID.test(publishingEventId);
}

function markerKey(publishingEventId) {
  return `publishing-event-${publishingEventId}`;
}

export async function readPublishingEventMarker(accessify, publishingEventId) {
  let stored;
  try {
    stored = await accessify.getData(markerKey(publishingEventId));
  } catch (err) {
    if (err.response?.status === 404) { return null; }
    throw err;
  }
  // axios parses any body that is valid JSON, whatever its content type, so a string
  // here is not a stored marker.
  if (typeof stored === 'string') {
    log().warn({ publishingEventId }, 'unreadable publishing event marker, ignoring it');
    return null;
  }
  return stored;
}

export async function writePublishingEventMarker(accessify, publishingEventId, status, details = {}) {
  const marker = { status, updatedAt: new Date().toISOString(), ...details };
  const expiresAtEpochSeconds = Math.floor(Date.now() / 1000) + MARKER_LIFETIME_SECONDS;
  await accessify.store(markerKey(publishingEventId), JSON.stringify(marker), 'application/json', { expiresAtEpochSeconds });
}

/*
Logs a failed write instead of throwing. Otherwise a storage error after the Marketo
program exists would stop the handler before it reports the program to CMP, and on the
failure path it would replace the error that caused the failure.
*/
export async function recordPublishingEventProgress(accessify, publishingEventId, status, details) {
  if (!publishingEventId) { return; }
  try {
    await writePublishingEventMarker(accessify, publishingEventId, status, details);
  } catch (err) {
    // The failed request itself is already logged, with its error, by requestCMP.
    log().warn({ publishingEventId, status }, 'could not record publishing event progress');
  }
}

export function isStillInProgress(marker) {
  if (marker?.status !== MARKER_STATUS.IN_PROGRESS) { return false; }
  const startedAt = Date.parse(marker.updatedAt);
  return Number.isFinite(startedAt) && Date.now() - startedAt < ABANDONED_AFTER_MS;
}
