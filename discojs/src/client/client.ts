import createDebug from "debug";

import type { Model } from "#models/index";
import type { DataType, Network } from "#types/index";
import type { Task } from "#task/index";
import { isWeightedBySamples } from "#task/index";
import type { WeightsContainer } from "#weights/index";
import type { Aggregator } from "#aggregator/index";
import type { RoundStatus } from "#training/types";
import { EventEmitter } from "#utils/event_emitter";

import { modelDecode } from "#serialization/index";

import type { EventConnection } from "#client/event_connection";
import type { RoundMetadata, RoundStats } from "#client/metadata";
import type { NodeID } from "#client/types";
import { MType } from "#client/mtype";
import { abortable, shortenId } from "#client/utils";
import { ClientCrashError, ClientDisconnectedError } from "#root/errors";

const debug = createDebug("discojs:client");

/**
 * Main, abstract, class representing a Disco client in a network, which handles
 * communication with other nodes, be it peers or a server.
 */
export abstract class Client<N extends Network> extends EventEmitter<{
  status: RoundStatus;
  participants: number;
  /**
   * The latest global model received from another node.
   * The weights are lent to the listeners for the duration of the call,
   * clone them to keep them longer.
   */
  modelSynced: WeightsContainer;
}> {
  // Own ID provided by the network's server.
  protected _ownId?: NodeID;
  // The network's server.
  protected _server?: EventConnection;
  // The aggregator's result produced after aggregation.
  protected aggregationResult?: Promise<WeightsContainer>;
  /**
   * When the server notifies clients to pause and wait until more
   * participants join, we rely on this promise to wait
   * until the server signals that the training can resume
   */
  protected promiseForMoreParticipants: Promise<void> | undefined = undefined;

  /**
   * When the server notifies the client that they can resume training
   * after waiting for more participants, we want to be able to display what
   * we were doing before waiting (training locally or updating our model).
   * We use this attribute to store the status to rollback to when we stop waiting
   */
  #previousStatus: RoundStatus | undefined;

  // Current number of participants including this client in the training session
  #nbOfParticipants: number = 1;
  /**
   * Whether the server sent us a more recent number of participants than the
   * one carried by the message answering our join request.
   */
  #nbOfParticipantsUpdatedSinceJoining = false;
  /**
   * AbortController used to signal a client crash.
   */
  #crashController = new AbortController();
  /**
   * AbortController used to signal that the client disconnected,
   * so that no wait on the server outlives the connection.
   */
  #disconnectController = new AbortController();
  /**
   * Aborted on a crash, disconnection, or explicit stop, whichever comes first.
   */
  #stopSignal = AbortSignal.any([
    this.#crashController.signal,
    this.#disconnectController.signal,
  ]);

  constructor(
    public readonly url: URL, // The network server's URL to connect to
    public readonly task: Task<DataType, N>, // The client's corresponding task
    public readonly aggregator: Aggregator,
  ) {
    super();

    // Making sure the task and aggregator agree on weighting by samples
    // Federated: it avoids that a client gets crashed by the server
    // Decentralized: it ensures that clients don't reject their contributions
    if (
      isWeightedBySamples(task.trainingInformation) !==
      aggregator.weightBySamples
    )
      throw new Error(
        "the task and the aggregator disagree on weighting contributions by their number of samples",
      );
  }

  /**
   * Communication callback called at the beginning of every training round.
   */
  abstract onRoundBeginCommunication(): Promise<void>;

  /**
   * Communication callback called the end of every training round.
   * @param weights The local weight update resulting for the current local training round
   * @param stats Optional local round stats used to build per-round wire metadata
   * @returns aggregated weights or the local weights upon error
   */
  abstract onRoundEndCommunication(
    weights: WeightsContainer,
    stats?: RoundStats,
  ): Promise<WeightsContainer>;

  /**
   * Builds per-round wire metadata from local round stats by asking the aggregator
   * for its contribution metadata. Returns `undefined` when no metadata is needed
   * so nothing extra is sent on the wire.
   */
  protected buildRoundMetadata(stats?: RoundStats): RoundMetadata | undefined {
    const aggregation = this.aggregator.makeMetadata(stats);
    return aggregation !== undefined ? { aggregation } : undefined;
  }

  /**
   * Handles the connection process from the client to any sort of network server.
   * This method is overriden by the federated and decentralized clients
   * By default, it fetches and returns the server's base model
   */
  async connect(): Promise<Model<DataType>> {
    return this.getLatestModel();
  }

  /** Interrupt network waits without disposing the trainer's partial model. */
  requestStop(): void {
    this.#disconnectController.abort(new ClientDisconnectedError());
  }

  /**
   * Handles the disconnection process of the client from any sort of network server.
   */
  async disconnect(): Promise<void> {
    // Release the waits on the server, which would never resolve otherwise
    this.#disconnectController.abort(new ClientDisconnectedError());
    // Optional server for the local client
    // Makes it also safe on multiple calls
    await this._server?.disconnect();
    this._server = undefined;
    this._ownId = undefined;
    this.promiseForMoreParticipants = undefined;
  }

  /**
   * Emits the round status specified. It also stores the status emitted such that
   * if the server tells the client to wait for more participants, it can display
   * the waiting status and once enough participants join, it can display the previous status again
   */
  protected saveAndEmit(status: RoundStatus) {
    this.#previousStatus = status;
    this.emit("status", status);
  }

  /**
   * For both federated and decentralized clients, we listen to the server to tell
   * us whether there are enough participants to train. If not, we pause until further notice.
   * When a client connects to the server, the server answers with the session information (id,
   * number of participants) and whether there are enough participants.
   * When there are the server sends a new EnoughParticipant message to update the client.
   *
   * `setMessageInversionFlag` is used to address the following scenario:
   * 1. Client 1 connect to the server
   * 2. Server answers with message A containing "not enough participants"
   * 3. Before A arrives a new client joins. There are enough participants now.
   * 4. Server updates client 1 with message B saying "there are enough participants"
   * 5. Due to network and message sizes message B can arrive before A.
   * i.e. "there are enough participants" arrives before "not enough participants"
   * ending up with client 1 thinking it needs to wait for more participants.
   *
   * To keep track of this message inversion, `setMessageInversionFlag`
   * tells us whether a message inversion occurred (by setting a boolean to true)
   *
   * @param setMessageInversionFlag function flagging whether a message inversion occurred
   * between a NewNodeInfo message and an EnoughParticipant message.
   */
  protected setupServerCallbacks(setMessageInversionFlag: () => void) {
    this.#nbOfParticipantsUpdatedSinceJoining = false;
    this.#crashController = new AbortController();
    this.#disconnectController = new AbortController();
    this.#stopSignal = AbortSignal.any([
      this.#crashController.signal,
      this.#disconnectController.signal,
    ]);

    // Setup an event callback if the server signals that we should
    // wait for more participants
    this.server.on(MType.WaitingForMoreParticipants, (event) => {
      if (this.promiseForMoreParticipants !== undefined)
        throw new Error(
          "Server sent multiple WaitingForMoreParticipants messages",
        );
      debug(
        `[${shortenId(this.ownId)}] received WaitingForMoreParticipants message from server`,
      );
      // Display the waiting status right away
      this.emit("status", "not enough participants");
      this.#nbOfParticipantsUpdatedSinceJoining = true;
      this.nbOfParticipants = event.nbOfParticipants; // emits the `participants` event
      // Upon receiving a WaitingForMoreParticipants message,
      // the client will await for this promise to resolve before sending its
      // local weight update
      this.promiseForMoreParticipants = this.createPromiseForMoreParticipants();
    });

    // The server tells us whenever a participant joined or left, so that we
    // don't have to wait for the end of the round to display how many of us
    // are training together
    this.server.on(MType.ParticipantsUpdate, (event) => {
      this.#nbOfParticipantsUpdatedSinceJoining = true;
      this.nbOfParticipants = event.nbOfParticipants;
    });

    // As an example assume we need at least 2 participants to train,
    // When two participants join almost at the same time, the server
    // sends a NewNodeInfo with waitForMoreParticipants=true to the first participant
    // and directly follows with an EnoughParticipants message when the 2nd participant joins
    // However, the EnoughParticipants can arrive before the NewNodeInfo (which can be much bigger)
    // so we check whether we received the EnoughParticipants before being assigned a node ID
    this.server.once(MType.EnoughParticipants, (event) => {
      if (this._ownId === undefined) {
        setMessageInversionFlag();
        this.#nbOfParticipantsUpdatedSinceJoining = true;
        this.nbOfParticipants = event.nbOfParticipants;
      }
    });

    // The server notifies the client if there is a fatal error affecting this client
    // In this case, the client will be informed via a CrashClient message
    // The client will handle this error by aborting its current operation with a ClientCrashError.
    this.server.on(MType.CrashClient, ({ reason }) => {
      debug(
        `[${shortenId(this._ownId ?? "?")}] server reports a fatal error affecting this client with reason ${reason}`,
      );
      this.#crashController.abort(new ClientCrashError(reason));
    });
  }

  /**
   * Set the number of participants carried by the message answering our join
   * request.
   *
   * The server computes that count when sending its answer, which we can
   * process much later as the message also carries the model weights. Any
   * WaitingForMoreParticipants or EnoughParticipants message processed in the
   * meantime carries a more recent count, which we keep instead.
   */
  protected setNbOfParticipantsUponJoining(nbOfParticipants: number): void {
    if (this.#nbOfParticipantsUpdatedSinceJoining) return;
    this.nbOfParticipants = nbOfParticipants;
  }
  /**
   * Method called when the server notifies the client that there aren't enough
   * participants (anymore) to start/continue training
   * The method creates a promise that will resolve once the server notifies
   * the client that the training can resume via a subsequent EnoughParticipants message
   * @returns a promise which resolves when enough participants joined the session
   */
  protected async createPromiseForMoreParticipants(): Promise<void> {
    return new Promise<void>((resolve) => {
      // "once" is important because we can't resolve the same promise multiple times
      this.server.once(MType.EnoughParticipants, (event) => {
        debug(
          `[${shortenId(this.ownId)}] received EnoughParticipants message from server`,
        );
        // Emit the last status emitted before waiting if defined
        if (this.#previousStatus !== undefined)
          this.emit("status", this.#previousStatus);
        this.nbOfParticipants = event.nbOfParticipants;
        // Make sure to set the promise back to undefined
        this.promiseForMoreParticipants = undefined;
        resolve();
      });
    });
  }

  protected async waitForParticipantsIfNeeded(): Promise<void> {
    // we check if we are waiting for more participants before sending our weight update
    if (this.waitingForMoreParticipants) {
      // wait for the promise to resolve, which takes as long as it takes for new participants to join
      debug(
        `[${shortenId(this.ownId)}] is awaiting the promise for more participants`,
      );
      this.emit("status", "not enough participants");

      // Await the promise for more participants if it exists
      if (this.promiseForMoreParticipants !== undefined)
        await abortable(this.promiseForMoreParticipants, this.stopSignal);
    }
  }

  /**
   * Fetches the latest model available on the network's server, for the adequate task.
   * @returns The latest model
   */
  async getLatestModel(): Promise<Model<DataType>> {
    const url = new URL("", this.url.href);
    if (!url.pathname.endsWith("/")) {
      url.pathname += "/";
    }
    url.pathname += `tasks/${this.task.id}/model.json`;

    // A busy client (e.g. many simulated clients in one process) can send its request on
    // a kept-alive connection that the server has just closed, and the request fails with a
    // network error ("other side closed"). The download is a GET: retry it on a new connection.
    const attempts = 3;
    for (let attempt = 1; ; attempt++) {
      let encoded: Uint8Array;
      try {
        const response = await fetch(url);
        if (!response.ok)
          throw new Error(`fetch: HTTP status ${response.status}`);
        encoded = new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        // only network errors (TypeError, also for a body cut short) are retried, not HTTP errors
        if (!(error instanceof TypeError) || attempt === attempts) throw error;
        debug(
          `downloading the latest model failed (attempt ${attempt}/${attempts}), retrying: %o`,
          error,
        );
        await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
        continue;
      }
      return await modelDecode(encoded);
    }
  }

  // DecentralizedClient override the method to clean up round state
  abstract finishRound(_weights: WeightsContainer): void;

  /**
   * Number of contributors to a collaborative session
   * If decentralized, it should be the number of peers
   * If federated, it should the number of participants excluding the server
   * If local it should be 1
   */
  public get nbOfParticipants(): number {
    return this.#nbOfParticipants;
  }

  /**
   * Setter for the number of participants
   * It emits the number of participants to the client
   */
  public set nbOfParticipants(nbOfParticipants: number) {
    this.#nbOfParticipants = nbOfParticipants;
    this.emit("participants", nbOfParticipants);
  }

  get ownId(): NodeID {
    if (this._ownId === undefined) {
      throw new Error("the node is not connected");
    }
    return this._ownId;
  }

  get server(): EventConnection {
    if (this._server === undefined) {
      throw new Error("server undefined, not connected");
    }
    return this._server;
  }
  /**
   * Whether the client should wait until more
   * participants join the session, i.e. a promise has been created
   */
  get waitingForMoreParticipants(): boolean {
    return this.promiseForMoreParticipants !== undefined;
  }

  /**
   * Returns the AbortSignal aborted when the client crashes or disconnects.
   * Its reason is a ClientCrashError or a ClientDisconnectedError.
   * Waits on the server use it, as no message arrives after either.
   */
  get stopSignal(): AbortSignal {
    return this.#stopSignal;
  }
}
