import type { ClientEventMap } from 'src/repositories/websocket.repository.js';

/**
PixelUnion: which client events cross the tenant event channels.

A shared API delivers what its tenant's worker publishes, and what its own replicas publish, to
that tenant's sockets. Every key of `ClientEventMap` is classified here, so a new upstream event
has to be looked at before it can travel (a spec fails until it is). Sent by the worker, as seen
in the code: `on_upload_success`, `AssetUploadReadyV2`, `AssetEditReadyV2`, `on_person_thumbnail`
(job.service), `on_asset_update` (after a sidecar write, in metadata extraction), `on_asset_hidden`
(live photo linking, in metadata extraction), `on_asset_delete` (asset deletion job),
`on_user_delete` (user deletion job), `on_notification` (job errors), `on_new_release` (version
check job). The rest is sent by API request handlers (trash, restore, stacks, albums, sessions,
integrity reports); it has to cross between replicas, because the socket of a user may be on
another one. Nothing sends `on_config_update` in shared mode: it follows a `ConfigUpdate` event,
which a shared API refuses and which no worker emits.

- `relay`: delivered locally, published for other replicas, accepted from a worker.
- `local`: only ever delivered by the process that made it. Never published, never accepted.
- `refuse`: neither delivered nor accepted. Sending it locally is dropped with a warning.
*/
export type ClientEventAction = 'relay' | 'local' | 'refuse';

const relay = (reason: string) => ({ action: 'relay' as const, reason });
const local = (reason: string) => ({ action: 'local' as const, reason });
const refuse = (reason: string) => ({ action: 'refuse' as const, reason });

export const CLIENT_EVENT_POLICY: Record<keyof ClientEventMap, { action: ClientEventAction; reason: string }> = {
  on_upload_success: relay('sent by the worker when an upload has been processed'),
  on_user_delete: relay('sent by the worker, in the user deletion job'),
  on_asset_delete: relay('sent by the worker, in the asset deletion job'),
  on_asset_trash: relay(
    'sent by API handlers (trash, integrity reports); the socket of the user may be on another replica',
  ),
  on_asset_update: relay('sent by the worker after a sidecar write, and by API handlers'),
  on_asset_hidden: relay('sent by the worker, when metadata extraction links a live photo video, and by API handlers'),
  on_asset_restore: relay('sent by API handlers; the socket of the user may be on another replica'),
  on_asset_stack_update: relay('sent by API handlers; the socket of the user may be on another replica'),
  on_album_update: relay('sent by API handlers; the socket of the user may be on another replica'),
  on_person_thumbnail: relay('sent by the worker when a face thumbnail is ready'),
  on_server_version: local('sent to the socket that just connected, by the replica it connected to'),
  on_config_update: refuse('follows a ConfigUpdate event, which a shared API refuses and no worker emits'),
  on_new_release: relay('sent by the worker (version check); a tenant may be told a new release exists'),
  on_notification: relay('sent by the worker (job errors) and by API handlers'),
  on_session_delete: relay('sent by API handlers; the socket of the session may be on another replica'),
  AssetUploadReadyV2: relay('sent by the worker when an upload has been processed'),
  AppRestartV1: refuse('maintenance mode does not exist on a shared API, so there is nothing to restart'),
  AssetEditReadyV2: relay('sent by the worker when an edit has been rendered'),
};

export const clientEventAction = (event: string): ClientEventAction | undefined =>
  Object.hasOwn(CLIENT_EVENT_POLICY, event) ? CLIENT_EVENT_POLICY[event as keyof ClientEventMap].action : undefined;
