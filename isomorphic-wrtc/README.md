# isomorphic-wrtc

Import `wrtc` from `@epfml/isomorphic-wrtc` to use `RTCPeerConnection`, `RTCSessionDescription` and `RTCIceCandidate` for data channels.

- Node.js uses [`@webrtc-node/webrtc`](https://github.com/webrtc-node/webrtc). Install this peer dependency alongside the adapter on Node.js 20 or newer. If you configure a TURN relay, it must support UDP.
- Browsers use their built-in WebRTC implementation.
