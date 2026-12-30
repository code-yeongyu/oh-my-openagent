// Vendored from sisyphuslabs/omo-relay-daemon@dbc3ff7841c93b901476842f242d4bc9fb711604 packages/local-api/src/protocol-control.ts
import type { HandLinkFamily, HandLinkMode } from "./approval-families.ts";
import type { StatusUpdatePhase } from "./vocabulary.ts";

// #184 D1: the host's attach setting. Local only: served on this device's own local API, never over the relay.
export type ControlAttachGet = { readonly id: string; readonly type: "control.attach.get" };
export type ControlAttachSet = {
  readonly id: string;
  readonly type: "control.attach.set";
  readonly attached: boolean;
};
/** changedAt is the RFC 3339 UTC time of the last set, or "" when the device never stored one (attached). */
export type ControlAttachState = { readonly attached: boolean; readonly changedAt: string };

// #401: the saved remote-commands switch. Local only, like the attach setting.
export type ControlRemoteCommandsGet = {
  readonly id: string;
  readonly type: "control.remote_commands.get";
};
export type ControlRemoteCommandsSet = {
  readonly id: string;
  readonly type: "control.remote_commands.set";
  readonly enabled: boolean;
};
/**
 * enabled is the saved value (true when never set); changedAt is the RFC 3339 UTC time of the last set, or "".
 * overridden: this run started with --no-remote-commands, so remote commands are off until the next run whatever the
 * saved value says; a set still saves.
 */
export type ControlRemoteCommandsState = {
  readonly enabled: boolean;
  readonly changedAt: string;
  readonly overridden: boolean;
};
// #1294: the host-local consent for managed senders' hand_link batches. Local only, owner clients only, like the
// remote-commands switch; denied until allowed.
export type ControlHandLinkGet = { readonly id: string; readonly type: "control.hand_link.get" };
export type ControlHandLinkSet = {
  readonly id: string;
  readonly type: "control.hand_link.set";
  readonly allowed: boolean;
};
/** allowed is false when never set; changedAt is the RFC 3339 UTC time of the last set, or "" when never set. */
export type ControlHandLinkState = { readonly allowed: boolean; readonly changedAt: string };
// #1295: the owner's approval mode per side-effecting family of a hosted agent's calls on this device. Local only,
// owner clients only, like the hand_link consent. A set names one or more families; the others keep their mode.
export type HandLinkModes = { readonly [F in HandLinkFamily]: HandLinkMode };
export type ControlHandLinkApprovalsGet = {
  readonly id: string;
  readonly type: "control.hand_link.approvals.get";
};
export type ControlHandLinkApprovalsSet = {
  readonly id: string;
  readonly type: "control.hand_link.approvals.set";
  readonly modes: Partial<HandLinkModes>;
};
/**
 * modes: the stored mode of every family (deny when never set); effective: what the device applies (eval, agents and
 * threads never looser than shell and write); changedAt: RFC 3339 UTC time of the latest set, or "" when never set.
 */
export type ControlHandLinkApprovalsState = {
  readonly modes: HandLinkModes;
  readonly effective: HandLinkModes;
  readonly changedAt: string;
};
// #774: the optional session.attach fields. `seqs: true` keeps `seqs` on this attach's session.records whatever the
// client's version; `resume` (implies seqs) names the last record the client applied, so a replay of that attach_id
// sends only the records after it.
export type AttachResume = { readonly attach_id: number; readonly seq: number };
// #896: the newest entry the client holds for the session; the first snapshot the attach gets is trimmed after it.
export type AttachFrom = { readonly last_entry_id: string };
export type AttachFeatures = {
  readonly seqs?: true;
  readonly resume?: AttachResume;
  readonly from?: AttachFrom;
};

// #829 P2 (design B.1): an update candidate in trial. status.get carries `update` while this build is the target of an
// update record; ready says whether the installer may commit it (ready_reason names why not, null when ready).
export type StatusUpdate = {
  readonly update_id: string;
  readonly phase: StatusUpdatePhase;
  readonly target_version: string;
  readonly ready: boolean;
  readonly ready_reason: string | null;
};
// The installer, and only it, commits the candidate it verified ready: the candidate then takes new work.
// omo#13037 A7.2.1: the saved wake switch. Local only, owner clients only, like the two settings above.
export type ControlSessionWakeGet = {
  readonly id: string;
  readonly type: "control.session_wake.get";
};
export type ControlSessionWakeSet = {
  readonly id: string;
  readonly type: "control.session_wake.set";
  /** null removes the stored value, so the build default applies. */
  readonly enabled: boolean | null;
};
/**
 * enabled is the effective value; stored is the stored value (null: nothing stored, the build default applies;
 * "unreadable": a stored value that does not parse, or a failed read, which reads off until a set repairs it);
 * overridden: this run cannot list the feature whatever the switch says (started without remote commands).
 */
export type ControlSessionWakeState = {
  readonly enabled: boolean;
  readonly stored: boolean | null | "unreadable";
  readonly changedAt: string;
  readonly overridden: boolean;
};
// #1259: the hand's attach/detach toggle of a hosted session, served by relayd so the hand's own host refuses a detached
// session at once (deny first, then the account service). Local only, owner clients only, like the settings above.
export type HostedAttachment = {
  readonly id: string;
  readonly type: "hosted.attachment";
  readonly session: string;
  readonly attached: boolean;
  /**
   * #1022 (decision 0027 s4, LEAD ruling 2026-12-18): the families the owner consented to on the link screen, written
   * `allow` (source user) once the account service confirms the attach. Only with `attached: true`; absent, an attach
   * seeds `prompt` as before.
   */
  readonly allow?: readonly HandLinkFamily[];
};
/** attached is what the account service confirmed; any other outcome is an error and a detach stays denied locally. */
export type HostedAttachmentState = { readonly attached: boolean };
/**
 * #1022: the hosted sessions this device is the hand of, as the account service lists them (GET
 * /v1/hosted/sessions?hand=self), so the owner can consent to one on its own device. Local only, owner clients only.
 */
export type HostedSessions = {
  readonly id: string;
  readonly type: "hosted.sessions";
};
export type HostedSessionRow = {
  readonly session: string;
  readonly created_ms: number;
  /** The account service's state: not detached. */
  readonly attached: boolean;
  /** This device holds the session's hand_link grant (an attach confirmed here, hosted.attachment); else its calls are refused. */
  readonly linked: boolean;
};
export type HostedSessionsState = { readonly sessions: readonly HostedSessionRow[] };
export type UpdateCommitted = {
  readonly id: string;
  readonly type: "owner.update_committed";
  readonly update_id: string;
};
export type ControlRequest =
  | ControlAttachGet
  | ControlAttachSet
  | ControlRemoteCommandsGet
  | ControlRemoteCommandsSet
  | ControlSessionWakeGet
  | ControlSessionWakeSet
  | HostedAttachment
  | HostedSessions
  | ControlHandLinkGet
  | ControlHandLinkSet
  | ControlHandLinkApprovalsGet
  | ControlHandLinkApprovalsSet
  | UpdateCommitted;
export type ControlResponseData = {
  readonly "control.attach.get": ControlAttachState;
  readonly "control.attach.set": ControlAttachState;
  readonly "control.remote_commands.get": ControlRemoteCommandsState;
  readonly "control.remote_commands.set": ControlRemoteCommandsState;
  readonly "control.session_wake.get": ControlSessionWakeState;
  readonly "control.session_wake.set": ControlSessionWakeState;
  readonly "hosted.attachment": HostedAttachmentState;
  readonly "hosted.sessions": HostedSessionsState;
  readonly "control.hand_link.get": ControlHandLinkState;
  readonly "control.hand_link.set": ControlHandLinkState;
  readonly "control.hand_link.approvals.get": ControlHandLinkApprovalsState;
  readonly "control.hand_link.approvals.set": ControlHandLinkApprovalsState;
  readonly "owner.update_committed": { readonly [key: string]: never };
};
