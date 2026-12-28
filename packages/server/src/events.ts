import { EventEmitter } from "node:events";
import type { ControlEvent, ControlEventType } from "@acs/shared";
import { id, now } from "./utils.js";

export class EventBus {
  private readonly emitter = new EventEmitter();
  private readonly backlog: ControlEvent[] = [];
  private readonly maxBacklog: number;

  constructor(maxBacklog = 300) {
    this.maxBacklog = maxBacklog;
  }

  publish(type: ControlEventType, payload: unknown, projectId?: string): ControlEvent {
    const event: ControlEvent = {
      id: id("evt"),
      type,
      payload,
      projectId,
      createdAt: now(),
    };

    this.backlog.push(event);
    if (this.backlog.length > this.maxBacklog) {
      this.backlog.shift();
    }

    this.emitter.emit("event", event);
    return event;
  }

  subscribe(listener: (event: ControlEvent) => void): () => void {
    this.emitter.on("event", listener);
    return () => this.emitter.off("event", listener);
  }

  recent(): ControlEvent[] {
    return [...this.backlog];
  }
}
