import { type LinkUnavailable, LinkUnavailableError, socketLink } from "./link.ts";

type Opener = Parameters<typeof socketLink>[0];

/**
 * What a host offers, remembered per host boot. A socket that never opened is told apart by asking the same path
 * without an upgrade (`probe`, through the same transport): a host from before /ws/fap answers it with its page (200),
 * while a host that has it answers 401, 403, 426 or 503, and a lost carrier answers nothing. Only the first is
 * remembered, and only while this page's terminal socket to the same host is connected (`terminalConnected`), so a
 * page served from elsewhere cannot stand for the host; it lasts until the host's boot id changes.
 */
export function linkSupport(open: Opener, probe: () => Promise<number>, terminalConnected: () => boolean) {
  const notOffered = new Set<string>();

  const whyNotOpened = async (): Promise<LinkUnavailable> => {
    try {
      return await probe() === 200 && terminalConnected() ? { reason: "not_offered" } : { reason: "lost" };
    } catch {
      return { reason: "lost" };
    }
  };

  return {
    /** A link to the host of this boot, or why there is none; `bootId` is the host's `web_ui.boot_id`. */
    async connect(bootId: string): Promise<{ link: ReturnType<typeof socketLink> } | { unavailable: LinkUnavailable }> {
      if (notOffered.has(bootId)) {
        // the memory holds only while the terminal socket to that host is up; without it, it is dropped and asked again
        if (terminalConnected()) return { unavailable: { reason: "not_offered" } };
        notOffered.delete(bootId);
      }
      const link = socketLink(open);
      try {
        await link.hello();
        return { link };
      } catch (error) {
        const said: LinkUnavailable = error instanceof LinkUnavailableError ? error.why : { reason: "lost" };
        const why = link.opened() ? said : await whyNotOpened();
        if (why.reason === "not_offered") notOffered.add(bootId);
        await link.close();
        return { unavailable: why };
      }
    },
  };
}
