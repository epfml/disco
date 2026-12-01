import { List, Map, Range, Seq, Set } from "immutable";
import wrtc from "@epfml/isomorphic-wrtc";

import type { NodeID } from "#client/types";
import { EventEmitter } from "#utils/event_emitter";
import {
  type MessageID,
  type ChunkID,
  Packet,
} from "#client/decentralized/packet";

// at which interval to poll
const TICK = 10;

// how long to wait for sent messages to be received before giving up
export const MAX_DRAIN_TIME = 10_000;

// Fallback SCTP message size per RFC 8841 / WebRTC spec when transport is not yet connected
const SAFE_MAX_MESSAGE_SIZE = 65_536;

// Keep individual messages small even when the transport permits much more.
const MAX_CHUNK_SIZE = 65_536;
const HIGH_WATER_MARK = 1024 * 1024;
const LOW_WATER_MARK = HIGH_WATER_MARK / 2;

export const DEFAULT_RTC_CONFIGURATION: RTCConfiguration = {
  iceServers: [
    {
      urls: [
        "stun:stun.l.google.com:19302",
        "stun:global.stun.twilio.com:3478",
      ],
    },
  ],
};

export type SignalData =
  | RTCSessionDescriptionInit
  | { type: "candidate"; candidate: RTCIceCandidateInit };

export type PeerEvents = {
  close: void;
  connect: void;
  error: Error;
  signal: SignalData;
  data: Uint8Array;
  [key: string]: unknown;
};

// Peer adds message fragmentation, flow control, and receipt acknowledgements
// over standard WebRTC RTCPeerConnection and RTCDataChannel.
//
// WebRTC implementations have various maximum message sizes (e.g. 256 KiB in Chromium).
// For large models (megabytes to gigabytes), messages are split into chunks
// and reconstructed on the receiving peer.
//
// As the WebRTC DataChannel is not a stream, we frame each chunk with a message ID,
// chunk counter, and total chunk count. Once a message is fully received, its ID is sent back
// with ACK_CHUNK_ID so the sender can drain before closing the connection.
/** Platform-neutral peer transport; implementations must emit events asynchronously. */
export interface PeerTransport {
  /** When true, the consumer may detach received buffers after emission. */
  readonly transferableData?: boolean;
  on<K extends keyof PeerEvents>(
    event: K,
    listener: (value: PeerEvents[K]) => void,
  ): void;
  signal(signal: SignalData): void;
  /** With transfer enabled, the caller gives up ownership of the buffer. */
  send(data: Uint8Array, options?: { transfer?: boolean }): void;
  drain(timeout?: number): Promise<void>;
  destroy(): Promise<void>;
}

export type PeerFactory = (id: NodeID, isInitiator: boolean) => PeerTransport;

export class Peer extends EventEmitter<PeerEvents> implements PeerTransport {
  readonly transferableData = true;
  private readonly pc: RTCPeerConnection;
  private channel?: RTCDataChannel;
  private isDestroyed = false;
  private useBufferPolling = false;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private signalQueue = Promise.resolve();
  private queuedCandidates: RTCIceCandidateInit[] = [];

  private sendCounter: MessageID = 0;
  private sendQueue = List<Packet>();
  private unacknowledged = Set<MessageID>();

  private receiving = Map<
    MessageID,
    {
      total?: number;
      chunks: Map<ChunkID, Buffer>;
    }
  >();

  /**
   * @param id Remote peer identifier.
   * @param isInitiator Whether this peer creates the data channel and offer.
   * @param rtcConfig Optional WebRTC configuration; defaults to public STUN servers.
   */
  constructor(
    public readonly id: NodeID,
    isInitiator: boolean = false,
    rtcConfig: RTCConfiguration = DEFAULT_RTC_CONFIGURATION,
  ) {
    super();

    this.pc = new wrtc.RTCPeerConnection(rtcConfig);

    this.pc.onicecandidate = (event) => {
      if (event.candidate) {
        const candidate: RTCIceCandidateInit = event.candidate.toJSON();
        this.emit("signal", { type: "candidate", candidate });
      }
    };

    this.pc.onconnectionstatechange = () => {
      const state = this.pc.connectionState;
      if (state === "failed" || state === "closed") {
        void this.destroy();
      }
    };

    if (isInitiator) {
      const channel = this.pc.createDataChannel("disco");
      this.setupChannel(channel);
      queueMicrotask(() => {
        void this.makeOffer();
      });
    } else {
      this.pc.ondatachannel = (event) => {
        this.setupChannel(event.channel);
      };
    }
  }

  private setupChannel(channel: RTCDataChannel): void {
    if (this.isDestroyed) {
      channel.close();
      return;
    }
    this.channel = channel;
    this.channel.binaryType = "arraybuffer";
    // @roamhq/wrtc needs polling because it does not implement low-buffer events.
    this.useBufferPolling = !("bufferedAmountLowThreshold" in channel);
    if (!this.useBufferPolling) {
      this.channel.bufferedAmountLowThreshold = LOW_WATER_MARK;
    }

    this.channel.onopen = () => {
      this.emit("connect", undefined);
      this.flush();
    };

    this.channel.onmessage = (event: MessageEvent) => {
      try {
        const data = Buffer.isBuffer(event.data)
          ? event.data
          : Buffer.from(event.data as ArrayBuffer);
        this.handleData(data);
      } catch (err) {
        this.emit("error", err instanceof Error ? err : new Error(String(err)));
      }
    };

    this.channel.onbufferedamountlow = () => {
      this.flush();
    };

    this.channel.onclose = () => {
      void this.destroy();
    };

    this.channel.onerror = (event) => {
      const message =
        "error" in event && event.error instanceof Error
          ? event.error.message
          : "DataChannel error";
      this.emit("error", new Error(message));
      void this.destroy();
    };
  }

  private async makeOffer(): Promise<void> {
    if (this.isDestroyed) return;
    try {
      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription(offer);
      if (this.isDestroyed) return;
      this.emit("signal", {
        type: "offer",
        sdp: offer.sdp,
      });
    } catch (err) {
      this.emit("error", err instanceof Error ? err : new Error(String(err)));
    }
  }

  signal(signal: SignalData): void {
    this.signalQueue = this.signalQueue
      .then(() => this.handleSignal(signal))
      .catch((err) => {
        this.emit("error", err instanceof Error ? err : new Error(String(err)));
      });
  }

  private async handleSignal(signal: SignalData): Promise<void> {
    if (this.isDestroyed) return;

    if (signal.type === "offer") {
      if (signal.sdp === undefined) {
        throw new Error("signal offer without session description");
      }
      await this.pc.setRemoteDescription(
        new wrtc.RTCSessionDescription({ type: "offer", sdp: signal.sdp }),
      );
      await this.drainQueuedCandidates();
      const answer = await this.pc.createAnswer();
      await this.pc.setLocalDescription(answer);
      if (this.isDestroyed) return;
      this.emit("signal", {
        type: "answer",
        sdp: answer.sdp,
      });
    } else if (signal.type === "answer") {
      if (signal.sdp === undefined) {
        throw new Error("signal answer without session description");
      }
      await this.pc.setRemoteDescription(
        new wrtc.RTCSessionDescription({ type: "answer", sdp: signal.sdp }),
      );
      await this.drainQueuedCandidates();
    } else if (signal.type === "candidate") {
      if (!signal.candidate) return;
      if (this.pc.remoteDescription && this.pc.remoteDescription.type) {
        await this.pc.addIceCandidate(
          new wrtc.RTCIceCandidate(signal.candidate),
        );
      } else {
        this.queuedCandidates.push(signal.candidate);
      }
    }
  }

  private async drainQueuedCandidates(): Promise<void> {
    for (const c of this.queuedCandidates) {
      try {
        await this.pc.addIceCandidate(new wrtc.RTCIceCandidate(c));
      } catch {
        // Ignore candidate errors if transport already connected
      }
    }
    this.queuedCandidates = [];
  }

  send(data: Uint8Array): void {
    const msg = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const messageID = this.sendCounter;
    const chunks = this.chunk(msg);
    this.unacknowledged = this.unacknowledged.add(messageID);
    this.sendQueue = this.sendQueue.concat(chunks);
    this.flush();
  }

  private acknowledge(messageID: MessageID): void {
    const ack = Packet.ack(messageID);
    this.sendQueue = this.sendQueue.push(ack);
    this.flush();
  }

  private flush(): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    let recheck = this.useBufferPolling;

    try {
      if (
        this.isDestroyed ||
        !this.channel ||
        this.channel.readyState !== "open"
      ) {
        return;
      }

      while (!this.sendQueue.isEmpty()) {
        const chunk = this.sendQueue.first();
        if (chunk === undefined) break;
        const data = chunk.encode();
        if (this.channel.bufferedAmount + data.length > HIGH_WATER_MARK) {
          return;
        }
        this.channel.send(data as ArrayBufferView<ArrayBuffer>);
        this.sendQueue = this.sendQueue.shift();
      }
    } catch (err) {
      // An error can interrupt refill below the low watermark, so another
      // threshold crossing may never happen. Schedule an explicit retry.
      recheck = true;
      this.emit(
        "error",
        err instanceof Error ? err : new Error("Failed to send chunk"),
      );
    } finally {
      if (
        recheck &&
        !this.isDestroyed &&
        this.channel?.readyState === "open" &&
        !this.sendQueue.isEmpty()
      ) {
        this.flushTimer = setTimeout(() => this.flush(), TICK);
      }
    }
  }

  private get maxChunkSize(): number {
    return Math.min(
      MAX_CHUNK_SIZE,
      this.pc.sctp?.maxMessageSize || SAFE_MAX_MESSAGE_SIZE,
    );
  }

  private chunk(b: Buffer): Seq.Indexed<Packet> {
    const messageID = this.sendCounter;
    this.sendCounter++;
    if (this.sendCounter > 0xffff) {
      throw new Error("too many messages sent to this peer");
    }

    let tail = Seq.Indexed<Buffer>([]);
    if (b.length > this.maxChunkSize - Packet.FIRST_HEADER_SIZE) {
      tail = Range(
        this.maxChunkSize - Packet.FIRST_HEADER_SIZE,
        b.length,
        this.maxChunkSize - Packet.HEADER_SIZE,
      ).map((offset) =>
        b.subarray(offset, offset + this.maxChunkSize - Packet.HEADER_SIZE),
      );
    }

    const totalChunkCount = 1 + tail.count();
    if (totalChunkCount >= Packet.ACK_CHUNK_ID) {
      throw new Error(
        `The payload is too big: ${totalChunkCount} chunks exceeds max chunks (${Packet.ACK_CHUNK_ID})`,
      );
    }

    const firstPayload = b.subarray(
      0,
      Math.min(b.length, this.maxChunkSize - Packet.FIRST_HEADER_SIZE),
    );
    const headerChunk = Packet.firstChunk(
      messageID,
      totalChunkCount,
      firstPayload,
    );

    return Seq.Indexed([headerChunk]).concat(
      Range(1, Number.POSITIVE_INFINITY)
        .zip(tail)
        .map(([id, raw]) => Packet.chunk(messageID, id, raw)),
    );
  }

  // Resolves once every message sent so far has been received,
  // as destroying the peer drops whatever is still in transit.
  // Gives up after a while in case the other peer is gone.
  public async drain(timeout: number = MAX_DRAIN_TIME): Promise<void> {
    const deadline = Date.now() + timeout;
    while (
      !this.isDestroyed &&
      this.channel?.readyState === "open" &&
      !this.unacknowledged.isEmpty() &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, TICK));
    }
  }

  async destroy(): Promise<void> {
    if (this.isDestroyed) return;
    this.isDestroyed = true;

    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.pc.onicecandidate = null;
    this.pc.onconnectionstatechange = null;
    this.pc.ondatachannel = null;
    if (this.channel) {
      this.channel.onopen = null;
      this.channel.onmessage = null;
      this.channel.onbufferedamountlow = null;
      this.channel.onclose = null;
      this.channel.onerror = null;
    }
    this.sendQueue = List();
    this.unacknowledged = Set();
    this.receiving = Map();
    this.queuedCandidates = [];

    this.channel?.close();
    this.pc.close();

    this.emit("close", undefined);
    return Promise.resolve();
  }

  private handleData(data: Buffer): void {
    const packet = Packet.decode(data);
    if (packet.isAck) {
      this.unacknowledged = this.unacknowledged.delete(packet.messageID);
      return;
    }

    const received = this.receiving.get(packet.messageID, {
      total: undefined,
      chunks: Map<ChunkID, Buffer>(),
    });
    let total = received.total;
    const chunks = received.chunks;

    if (chunks.has(packet.chunkID)) {
      throw new Error(
        `chunk ${packet.messageID}:${packet.chunkID} already received`,
      );
    }

    // Receive the header message
    if (packet.isFirstChunk) {
      if (total !== undefined) {
        throw new Error("first header received twice");
      }

      const totalChunks = packet.totalChunks;
      if (totalChunks === undefined) {
        throw new Error("first chunk packet missing totalChunks");
      } else if (chunks.keySeq().some((id) => id >= totalChunks)) {
        throw new Error(
          "received total of chunk but got now-out-of-bound chunks",
        );
      }

      // Set the total number of chunks expected for this message ID
      total = totalChunks;
    }

    this.receiving = this.receiving.set(packet.messageID, {
      total,
      chunks: chunks.set(packet.chunkID, packet.payload),
    });

    const readyMessages = this.receiving
      .filter(
        ({ total, chunks }) => total !== undefined && chunks.size === total,
      )
      .sort()
      .map(({ chunks }) =>
        chunks
          .entrySeq()
          .toList()
          .sortBy(([id]) => id),
      )
      .map((chunks) => Buffer.concat(chunks.map(([_, b]) => b).toArray()));

    readyMessages.forEach((message, messageID) => {
      this.acknowledge(messageID);
      this.emit("data", message);
      this.receiving = this.receiving.delete(messageID);
    });
  }
}
