import type * as serialization from "#serialization/index";
import type { RoundMetadata } from "#client/metadata";
import type { NodeID } from "#client/types";

import { MType, hasMessageType } from "#client/mtype";
import type {
  ClientConnected,
  WaitingForMoreParticipants,
  EnoughParticipants,
  ParticipantsUpdate,
  CrashClient,
} from "#client/mtype";

// See ../messages.ts for doc
export type MessageFromServer =
  | NewFederatedNodeInfo
  | ReceiveServerPayload
  | WaitingForMoreParticipants
  | EnoughParticipants
  | ParticipantsUpdate
  | CrashClient;

export type MessageToServer = ClientConnected | SendPayload;

export interface NewFederatedNodeInfo {
  type: MType.NewFederatedNodeInfo;
  id: NodeID;
  waitForMoreParticipants: boolean;
  payload?: serialization.Encoded | null;
  round: number;
  nbOfParticipants: number;
}

export interface SendPayload {
  type: MType.SendPayload;
  payload: serialization.Encoded;
  round: number;
  // Optional per-round metadata (e.g. aggregator-specific fields)
  metadata?: RoundMetadata;
}
export interface ReceiveServerPayload {
  type: MType.ReceiveServerPayload;
  payload: serialization.Encoded;
  round: number;
  nbOfParticipants: number; // number of peers contributing to a federated training
}

export function isMessageFromServer(raw: unknown): raw is MessageFromServer {
  if (!hasMessageType(raw)) {
    return false;
  }

  switch (raw.type) {
    case MType.NewFederatedNodeInfo:
    case MType.ReceiveServerPayload:
    case MType.WaitingForMoreParticipants:
    case MType.EnoughParticipants:
    case MType.ParticipantsUpdate:
    case MType.CrashClient:
      return true;
  }

  return false;
}

export function isMessageToServer(raw: unknown): raw is MessageToServer {
  if (!hasMessageType(raw)) {
    return false;
  }

  switch (raw.type) {
    case MType.ClientConnected:
    case MType.SendPayload:
      return true;
  }

  return false;
}
