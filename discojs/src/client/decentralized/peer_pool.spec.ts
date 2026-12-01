import { Map, Range, Set } from "immutable";
import { assert, afterEach, beforeEach, describe, expect, it } from "vitest";

import type { EventConnection, PeerConnection } from "#client/event_connection";
import { MType } from "#client/mtype";
import type { NodeID } from "#client/types";

import type * as messages from "#client/decentralized/messages";
import { Peer } from "#client/decentralized/peer";
import {
  PeerPool,
  SHUTDOWN_GRACE_PERIOD,
} from "#client/decentralized/peer_pool";

// Exceeds SHUTDOWN_GRACE_PERIOD so slow CI runners do not time out during shutdown.
describe("peer pool", { timeout: 2 * SHUTDOWN_GRACE_PERIOD }, () => {
  let pools: Map<NodeID, PeerPool>;

  beforeEach(() => {
    const count = 3;

    pools = Map(
      Range(1, count + 1)
        .map(String)
        .map((id) => [
          id,
          new PeerPool(
            id,
            (peerId, isInitiator) =>
              new Peer(peerId, isInitiator, { iceServers: [] }),
          ),
        ]),
    );
  });

  afterEach(async () => {
    await Promise.all(pools.valueSeq().map((p) => p.shutdown()));
  });

  function mockServer(poolId: string): EventConnection {
    return {
      send: (msg): void => {
        const signal = msg as messages.SignalForPeer;
        const otherPool = pools.get(signal.peer);
        if (otherPool === undefined) {
          throw new Error(`signal for unknown pool: ${signal.peer}`);
        }
        otherPool.signal(poolId, signal.signal);
      },
      on: (): void => {
        /* nothing */
      },
      once: (): void => {
        /* nothing */
      },
      disconnect: (): Promise<void> => Promise.resolve(),
    };
  }

  function mockWeights(id: NodeID): messages.Payload {
    return {
      type: MType.Payload,
      peer: id,
      payload: Uint8Array.of(1, 2, 3),
      aggregationRound: 0,
      communicationRound: 0,
    };
  }

  async function getAllPeers(
    pools: Map<NodeID, PeerPool>,
  ): Promise<Map<NodeID, Map<NodeID, PeerConnection>>> {
    const ids = pools.keySeq().toSet();

    return Map(
      await Promise.all(
        pools
          .map(
            async (pool, poolID) =>
              await pool.getPeers(
                ids.remove(poolID),
                mockServer(poolID),
                () => {
                  // empty
                },
              ),
          )
          .entrySeq()
          .map(
            async ([id, p]) =>
              [id, await p] as [NodeID, Map<NodeID, PeerConnection>],
          )
          .toArray(),
      ),
    );
  }

  async function assertCanSendMessagesToEach(
    peersSets: Map<NodeID, Map<NodeID, PeerConnection>>,
  ): Promise<void> {
    const messages = peersSets
      .entrySeq()
      .map(([_, peers]) =>
        peers
          .keySeq()
          .map((id) => mockWeights(id))
          .toArray(),
      )
      .toArray()
      .flat();

    for (const [poolID, peers] of peersSets)
      for (const peer of peers.values()) peer.send(mockWeights(poolID));

    const exchanged = (
      await Promise.all(
        peersSets
          .valueSeq()
          .map(
            async (peers) =>
              await Promise.all(
                peers
                  .valueSeq()
                  .map(
                    async (peer) =>
                      await new Promise<messages.Payload>((resolve) => {
                        peer.on(MType.Payload, (data) => {
                          resolve(data);
                        });
                      }),
                  )
                  .toArray(),
              ),
          )
          .toArray(),
      )
    ).flat();

    assert.sameDeepMembers(exchanged, messages);
  }

  it("gets peers to connect to", async () => {
    const poolsPeers = await getAllPeers(pools);
    await assertCanSendMessagesToEach(poolsPeers);
  });

  it("doesn't reconnect known peers", async () => {
    const poolsPeersFirst = await getAllPeers(pools);
    await assertCanSendMessagesToEach(poolsPeersFirst);

    const poolsPeersSecond = await getAllPeers(pools);
    await assertCanSendMessagesToEach(poolsPeersSecond);
  });

  it("doesn't create peers once aborted", async () => {
    const pool = pools.get("1");
    if (pool === undefined) throw new Error("pool 1 not found");

    // Create the peers with the pool
    const sent: unknown[] = [];
    const server: EventConnection = {
      send: (msg): void => {
        sent.push(msg);
      },
      on: (): void => {},
      once: (): void => {},
      disconnect: (): Promise<void> => Promise.resolve(),
    };
    const controller = new AbortController();
    const reason = new Error("aborted");
    const peers = pool.getPeers(
      Set(["2", "3"]),
      server,
      () => {},
      controller.signal,
    );

    // As the peer connection creation is staggered with a delay,
    // aborting here should prevent any new peers from being created
    controller.abort(reason);

    // Make sure the promise rejects with the abort reason
    await expect(peers).rejects.toThrow(reason);

    // Leave the time for both staggered peers to be created (if any) and send their messages
    await new Promise((resolve) => setTimeout(resolve, 500));

    // Verify that no messages were sent since the peers should not have been created
    assert.isEmpty(sent);
  });

  it("stops waiting for the peers to connect once aborted", async () => {
    const pool = pools.get("1");
    if (pool === undefined) throw new Error("pool 1 not found");

    // Resolves once the pool created all the peers
    let peersCreated = (): void => {};
    const created = new Promise<void>((resolve) => {
      peersCreated = resolve;
    });

    // Drops any connection attempts
    const server: EventConnection = {
      send: (): void => {},
      on: (): void => {},
      once: (): void => {},
      disconnect: (): Promise<void> => Promise.resolve(),
    };
    const controller = new AbortController();
    const reason = new Error("aborted");
    const peers = pool.getPeers(
      Set(["2", "3"]),
      server,
      () => peersCreated(), // It is called between peer creation and connection attempts
      controller.signal,
    );

    // Wait until all peers have been created before aborting
    await created;

    // Wait some time to make sure we are in the connection phase
    await new Promise((resolve) => setTimeout(resolve, 500));

    // Abort the controller
    controller.abort(reason);

    // Ensure that the peers promise rejects due to the abort
    await expect(peers).rejects.toThrow(reason);
  });
});
