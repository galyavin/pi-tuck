import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Messages } from "./budget";

// The native custom entry survives a reload or fork. Identical operator text is still an operator turn.
export const RECOVERY_TYPE = "pi-tuck-recovery";
export const RECOVERY_HISTORY = "pi-tuck issued a one-reply recovery prompt after a thinking-only stop. It is no longer active.";
export const isRecovery = (entry: SessionEntry | undefined) =>
    entry?.type === "custom_message" && entry.customType === RECOVERY_TYPE;

export function recoveryHistory(messages: Messages): Messages {
    const last = messages.findLastIndex(m => m.role !== "system");
    if (!messages.some((m, i) => i < last && m.role === "custom" && m.customType === RECOVERY_TYPE)) return messages;
    return messages.map((m, i) => i < last && m.role === "custom" && m.customType === RECOVERY_TYPE
        ? { ...m, content: RECOVERY_HISTORY } : m);
}
