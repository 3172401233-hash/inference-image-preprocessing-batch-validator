import { EventEmitter } from 'node:events';

export const EVENT_TYPES = Object.freeze({
  BATCH_START: 'batch-start',
  REQUEST_START: 'request-start',
  STAGE_START: 'stage-start',
  STAGE_COMPLETE: 'stage-complete',
  STAGE_FAILED: 'stage-failed',
  REQUEST_COMPLETED: 'request-completed',
  REQUEST_FAILED: 'request-failed',
  CACHE_POLLUTION: 'cache-pollution',
  BATCH_COMPLETED: 'batch-completed',
});

/**
 * Typed event bus. Every published event is also emitted on the wildcard
 * `*` channel for collectors (e.g. tests waiting on request completion).
 */
export class PreprocessEventBus extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(50);
  }

  publish(type, payload = {}) {
    const event = { type, at: Date.now(), ...payload };
    this.emit(type, event);
    this.emit('*', event);
    return event;
  }

  collect() {
    const events = [];
    this.on('*', (event) => events.push(event));
    return events;
  }
}

export function createEventBus() {
  return new PreprocessEventBus();
}
