/**
 * The radio's stations (/fun/podcasts/): your favourite podcasts, in dial
 * order, from persona/radio.json. Each one plays its newest episode, read from the show's public RSS
 * feed on the server (src/lib/radio/feeds.ts), unless `pin` names an episode.
 *
 * `appleId` is the show's Apple Podcasts id, used only for its artwork (one
 * batched lookup, served small from Apple's image CDN). Feed URLs were checked
 * against Apple's directory and the shows' own pages.
 */
import radio from '@persona/radio.json';

export interface StationDef {
  /** Stable id, lowercase. */
  id: string;
  /** Name on the dial and the display. */
  name: string;
  /** Shorter name for the printed dial, if `name` is long. */
  dial?: string;
  /** Who makes it: a short line under the name. */
  by: string;
  feed: string;
  appleId: number;
  /** Play this episode instead of the newest: its <guid>, or failing that a title match. */
  pin?: { guid?: string; title?: RegExp };
}

/** As persona/radio.json writes a station: a title match is a pattern, with its flags. */
interface StationJson extends Omit<StationDef, 'pin'> {
  pin?: { guid?: string; title?: string; flags?: string };
}


export const STATIONS: readonly StationDef[] = (radio.stations as StationJson[]).map(({ pin, ...s }) =>
  pin ? { ...s, pin: { guid: pin.guid, title: pin.title ? new RegExp(pin.title, pin.flags) : undefined } } : s,
);
