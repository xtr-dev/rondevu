import { RondevuError } from './errors.js';

/** The part of a WebRTC implementation the SDK needs. Browsers provide it globally; Node needs a package. */
export interface RtcImplementation {
  RTCPeerConnection: typeof RTCPeerConnection;
}

/**
 * Picks the WebRTC implementation: the one passed in, the browser's, or the
 * optional `@roamhq/wrtc` package when running in Node.
 */
export async function resolveRtc(provided?: RtcImplementation): Promise<RtcImplementation> {
  if (provided) return provided;
  if (typeof globalThis.RTCPeerConnection === 'function') return { RTCPeerConnection: globalThis.RTCPeerConnection };
  try {
    // The name is held in a variable so bundlers targeting browsers do not try to resolve the Node-only package.
    const name = '@roamhq/wrtc';
    const module = (await import(name)) as { default?: RtcImplementation } & RtcImplementation;
    return module.default ?? module;
  } catch {
    throw new RondevuError(
      'failed',
      'No WebRTC implementation found. In Node, install @roamhq/wrtc or pass one as the `rtc` option.',
    );
  }
}

/** Serialises an ICE candidate for signaling without relying on `toJSON`, which not every implementation has. */
export function candidateToJson(candidate: RTCIceCandidate): Record<string, unknown> {
  return {
    candidate: candidate.candidate,
    sdpMid: candidate.sdpMid,
    sdpMLineIndex: candidate.sdpMLineIndex,
    usernameFragment: candidate.usernameFragment ?? undefined,
  };
}
