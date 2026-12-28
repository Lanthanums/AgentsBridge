import type { ServerResponse } from "node:http";
import { EventEmitter } from "node:events";
import { createEventSubscriptions } from "../../src/bridge/event-subscriptions.mjs";
import { subscribeEndpoint } from "../../src/bridge/event-stream-client.mjs";

const endpoint = { url: "http://localhost", token: "test" };
const source = Object.assign(new EventEmitter(), { events: () => [{ id: "ok", time: "", seq: 1, type: "event" }] });
const streams = createEventSubscriptions(source);
declare const response: ServerResponse;
streams.subscribe(response, { after: "0", collaborationId: null });
streams.close();
// @ts-expect-error Event sources must return sequenced events.
createEventSubscriptions(Object.assign(new EventEmitter(), { events: () => [{ id: "incomplete" }] }));
// @ts-expect-error A request cursor is a query string or a number.
streams.subscribe(response, { after: true });

subscribeEndpoint(endpoint, 0, (event) => event.seq + 1, { onOpen() {} });
// @ts-expect-error A connection must be bound to a credential.
subscribeEndpoint({ url: "http://localhost" }, 0, () => {});
// @ts-expect-error Consumers must interpret the payload before reading private fields.
subscribeEndpoint(endpoint, 0, (event) => event.data.text);
// @ts-expect-error Consumer cancellation takes a signal.
subscribeEndpoint(endpoint, 0, () => {}, { signal: new AbortController() });
