// https://github.com/patagona-technologies/isomorphic-wrtc/pull/1

declare const wrtc: {
  RTCSessionDescription: typeof RTCSessionDescription;
  RTCPeerConnection: typeof RTCPeerConnection;
  RTCIceCandidate: typeof RTCIceCandidate;
};

export type WRTC = typeof wrtc;
export default wrtc;
