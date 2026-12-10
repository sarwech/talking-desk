# The TV's trailers

One official trailer per title, for `tv:` in `persona/site.yaml`. "Official"
means uploaded by the studio, broadcaster, publisher or distributor's own
channel.

How each was checked (11 November 2026, from the build sandbox):

1. YouTube's oEmbed endpoint answers 200 for the id and names the title and the
   channel (`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=<id>&format=json`).
2. The embed page itself (`https://www.youtube-nocookie.com/embed/<id>`, fetched
   with a Referer) reports `previewPlayabilityStatus: OK` and
   `playableInEmbed: true`. oEmbed alone is not enough: it also answers 200 for
   age-restricted videos, which refuse to play in an embed.
3. The channel's own page says whose it is.

| Title | Kind | YouTube id | Video, as titled | Channel | Why this one |
|---|---|---|---|---|---|
| True Detective | show | `fVQUcaO4AvE` | True Detective - Season 1: Trailer - Official HBO UK | HBO UK (`@HBOsocial`, verified, "the official HBO UK Channel") | Season 1. HBO's main channel has no season 1 trailer. |
| Planet Earth | show | `c8aFcHFu8QM` | Planet Earth II: Official Extended Trailer \| BBC Earth | BBC Earth (`@bbcearth`, verified) | **Not the 2006 series.** No BBC channel (BBC, BBC Earth, BBC Studios, BBC America) has a trailer for the original; this is the sequel's. |
| Cosmos | show | `Fm4UV5_HsPA` | Cosmos: A Spacetime Odyssey Preview \| Cosmos: A Spacetime Odyssey | National Geographic (`@NatGeo`, verified) | A Spacetime Odyssey (2014), from one of its two broadcasters. FOX's channel could not be searched. |
| Interstellar | film | `2LqzF5WauAw` | Interstellar (2014) \| Original Theatrical Trailer 1 \| Paramount Movies | Interstellar Movie (`@InterstellarMovie`, Paramount's channel for the film) | The original theatrical trailer. Trailer 3 on the same channel is `0vxOhd4qlnA`. |
| The Matrix | film | `D4eJx-0g3Do` | The Matrix \| Original Theatrical Trailer \| World of Warner Bros. | Warner Bros. Rewind (`@WarnerBrosRewind`, verified) | The original theatrical trailer. The 4K re-release trailer is `nUEQNVV3Gfs` (Warner Bros. Entertainment). |
| Sunshine | film | `RrWuwVfqRYc` | New Sunshine Trailer | dnafilmsltd (`@dnafilmsltd`, links to dnafilms.com) | DNA Films produced it; the channel holds its 2007 trailers and cast interviews. Searchlight's channel has only featurettes. Small channel, not verified by YouTube. |
| The Lord of the Rings | film | `NYBKfdJOsRQ` | The Lord of the Rings: The Fellowship of the Ring (2001) - Official Trailer [HD] | The Lord of the Rings (`@LordoftheRingsMovie`, verified, "Official Youtube Page") | The Fellowship of the Ring. The 4K re-release trailer is `_nZdmwHrcnw` (Warner Bros. Entertainment). |
| Metal Gear Solid | game | `YzVmCjrzhv4` | METAL GEAR SOLID  MASTER COLLECTION Vol 1  Launch Trailer | KonamiAsia (`@KonamiAsia`, "KONAMI Asia official video channel") | The same launch trailer on Konami's main channel (`Ej-I-Qv8UkE`) is age-restricted and will not play in an embed. Konami's own embeddable alternative: `OI9_PFZtpsg` (Overview Trailer). |
| Mass Effect | game | `n8i53TtQ6IQ` | Mass Effect™ Legendary Edition Official Reveal Trailer (4K) | Mass Effect (`@masseffect`, verified) | Legendary Edition. |
| Baldur's Gate II | game | `tONHtATupkw` | Baldur's Gate II: Enhanced Edition Launch Trailer | Beamdog (`@Beamdog`) | Enhanced Edition, from its publisher. |
| Civilization IV | game | `zgwDKdX8QTc` | A Look Back at Civilization IV (2005) | Firaxis Games (`@FiraxisGames`, verified) | **A retrospective, not a trailer.** The original trailer is `9gKby5Glg_I` on "CivilizationTV" (69 subscribers, links to civilization.com), which could not be confirmed as 2K's. |

Refused: `Ej-I-Qv8UkE`, `mo_QG9_NXUc`, `x3VSPJb3gJE`, `HQaaudzUX8w` (Konami, age-restricted: unplayable in an embed); `470U3pvYiQw` (gone).
