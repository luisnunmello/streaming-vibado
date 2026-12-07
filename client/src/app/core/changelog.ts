/**
 * Release notes, newest first. Add an entry here whenever the app version changes (the bump script
 * reminds you). The modal shows the entry for the running version only.
 */
export interface Release {
  version: string;
  entries: string[];
}

export const CHANGELOG: Release[] = [
  {
    version: '1.4.0',
    entries: [
      'Stream from OBS: the room owner can now send audio and video from OBS Studio 30 or newer over WHIP, with a per-room stream key in the Studio.',
      'Fixed: a user allowed to watch several streams at once could only watch one; viewer pages are now counted by account, not by IP.',
      'New: this changelog. Close it to see it again next time, or choose "Don\'t show again" to stop it.',
    ],
  },
];

/** The release notes for a version, if there are any. */
export function releaseFor(version: string): Release | undefined {
  return CHANGELOG.find((r) => r.version === version);
}
