import createDebug from "debug";

import type { Model } from "#models/index";
import type { DataType } from "#types/index";
import type { WeightsContainer } from "#weights/index";
import { weightsEncode, weightsDecode } from "#serialization/index";
import { Client } from "#client/client";
import { MType, type ClientConnected } from "#client/mtype";
import {
  sendAndWaitWithRetry,
  waitMessage,
  WebSocketServer,
} from "#client/event_connection";
import * as messages from "#client/federated/messages";
import { shortenId } from "#client/utils";
import { isWeightedBySamples } from "#task/index";

const debug = createDebug("discojs:client:federated");

/**
 * Arbitrary node id assigned to the federated server which we are communicating with.
 * Indeed, the server acts as a node within the network. In the federated setting described
 * by this client class, the server is the only node which we are communicating with.
 */
const SERVER_NODE_ID = "federated-server-node-id";

/**
 * Client class that communicates with a centralized, federated server, when training
 * a specific task in the federated setting.
 *
 * See docs/FEDERATED.md for a description and schema of the event flow.
 *
 *
 */
export class FederatedClient extends Client<"federated"> {
  /**
   * Initializes the connection to the server, gets our node ID
   * as well as the latest training information: latest global model, current round and
   * whether we are waiting for more participants.
   */
  override async connect(): Promise<Model<DataType>> {
    const model = await super.connect(); // Get the server base model

    const serverURL = new URL("", this.url.href);
    switch (this.url.protocol) {
      case "http:":
        serverURL.protocol = "ws:";
        break;
      case "https:":
        serverURL.protocol = "wss:";
        break;
      default:
        throw new Error(`unknown protocol: ${this.url.protocol}`);
    }
    serverURL.pathname += `federated/${this.task.id}`;
    // Opens a new WebSocket connection with the server and listens to new messages over the channel
    this._server = await WebSocketServer.connect(
      serverURL,
      messages.isMessageFromServer,
      messages.isMessageToServer,
    );

    // c.f. setupServerCallbacks doc for explanation
    let receivedEnoughParticipants = false;
    this.setupServerCallbacks(() => (receivedEnoughParticipants = true));

    this.aggregator.registerNode(SERVER_NODE_ID);

    const msg: ClientConnected = {
      type: MType.ClientConnected,
    };
    const { id, waitForMoreParticipants, payload, round, nbOfParticipants } =
      await sendAndWaitWithRetry(this.server, msg, MType.NewFederatedNodeInfo, {
        signal: this.stopSignal,
      });

    // This should come right after receiving the message to make sure
    // we don't miss a subsequent message from the server
    // We check if the server is telling us to wait for more participants
    // and we also check if a EnoughParticipant message ended up arriving
    // before the NewFederatedNodeInfo
    if (waitForMoreParticipants && !receivedEnoughParticipants) {
      // Create a promise that resolves when enough participants join
      // The client will await this promise before sending its local weight update
      this.promiseForMoreParticipants = this.createPromiseForMoreParticipants();
    }
    if (this._ownId !== undefined) {
      throw new Error("received id from server but was already received");
    }
    this._ownId = id;
    debug(`[${shortenId(id)}] joined session at round ${round} `);
    this.aggregator.setRound(round);
    this.setNbOfParticipantsUponJoining(nbOfParticipants);
    // Upon connecting, the server answers with a boolean
    // which indicates whether there are enough participants or not
    debug(
      `[${shortenId(this.ownId)}] upon connecting, wait for participant flag %o`,
      this.waitingForMoreParticipants,
    );
    if (payload != null) {
      const latestWeights = weightsDecode(payload);
      try {
        model.weights = latestWeights;
      } finally {
        latestWeights.dispose();
      }
    } else debug(`[${shortenId(this.ownId)}] received an undefined payload`);

    return model;
  }

  /**
   * Disconnection process when user quits the task.
   */
  override async disconnect(): Promise<void> {
    this.aggregator.setNodes(this.aggregator.nodes.delete(SERVER_NODE_ID));
    await super.disconnect();
  }

  override onRoundBeginCommunication(): Promise<void> {
    // Throw if the client crashed or disconnected
    this.stopSignal.throwIfAborted();

    // Prepare the result promise for the incoming round
    this.aggregationResult = new Promise((resolve) =>
      this.aggregator.once("aggregation", resolve),
    );
    this.saveAndEmit("local training");
    return Promise.resolve();
  }

  /**
   * Send the local weight update to the server and waits (indefinitely) for the server global update
   * 
   * If the waitingForMoreParticipants flag is set, we first wait (also indefinitely) until the 
   * server notifies us that the training can resume.
   * 
  // NB: For now, we suppose a fully-federated setting.
   * @param weights Local weights sent to the server at the end of the local training round
   * @param nbSamples Number of samples trained on during the local training round
   * @returns the new global weights sent by the server
   */
  override async onRoundEndCommunication(
    weights: WeightsContainer,
    nbSamples: number,
  ): Promise<WeightsContainer> {
    if (this._ownId === undefined)
      throw new Error("no received ID from server");
    if (this.aggregationResult === undefined) {
      throw new Error("local aggregation result was not set");
    }

    // Throw if the client crashed or disconnected
    this.stopSignal.throwIfAborted();

    // First we check if we are waiting for more participants before sending our weight update
    await this.waitForParticipantsIfNeeded();
    this.saveAndEmit("updating model");
    // Send our local contribution to the server
    // and receive the server global update for this round as an answer to our contribution
    // the payloads are ours to dispose
    const payloads = this.aggregator.makePayloads(weights);
    const round = this.aggregator.round;
    try {
      const payloadToServer = payloads.get(SERVER_NODE_ID);
      if (payloadToServer === undefined)
        throw new Error("aggregator didn't make a payload for the server");

      // block-scope the encoded payload so the potentially large buffer can be GC'd
      // while we await the server's response below
      const payload = await weightsEncode(payloadToServer);
      debug(
        "[%s] encoded payload for round %d byteLength=%d",
        shortenId(this.ownId),
        round,
        payload.byteLength,
      );

      const msg: messages.SendPayload = {
        type: MType.SendPayload,
        payload,
        round,
      };
      // The number of samples is added only if the task weights contributions by it
      if (isWeightedBySamples(this.task.trainingInformation))
        msg.nbSamples = nbSamples;

      // Need to await the resulting global model right after sending our local contribution
      // to make sure we don't miss it
      this.server.send(msg);
    } finally {
      payloads.forEach((p) => p.dispose());
    }
    debug(
      `[${shortenId(this.ownId)}] sent its local update to the server for round ${round}`,
    );
    debug(
      `[${shortenId(this.ownId)}] is waiting for server update for round ${round + 1}`,
    );
    const {
      payload: payloadFromServer,
      round: serverRound,
      nbOfParticipants,
    } = await waitMessage(
      this.server,
      MType.ReceiveServerPayload,
      this.stopSignal,
    );
    this.nbOfParticipants = nbOfParticipants; // Save the current participants
    const serverResult = weightsDecode(payloadFromServer);
    this.aggregator.setRound(serverRound);

    return serverResult;
  }

  override finishRound(_weights: WeightsContainer): void {}
}
