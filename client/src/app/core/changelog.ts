/**
 * Release notes, newest first. Add an entry here whenever the app version changes (the bump script
 * reminds you). The modal shows the running version's entry; the Changelog page shows all of them.
 */
export interface Release {
  version: string;
  entries: string[];
}

export const CHANGELOG: Release[] = [
  {
    version: '1.6.1',
    entries: [
      'Friends: friend requests now need the other person to accept; friends rooms now also work through a random link (friends + link).',
    ],
  },
  {
    version: '1.6.0',
    entries: [
      'Friends: create an account without a code (redeem a code to stream), add friends from the viewer list or by name, and new rooms are friends-only by default. Private rooms still use a rotating secret link.',
    ],
  },
  {
    version: '1.5.0',
    entries: [
      'Stream from a camera: the studio can now capture a webcam or the camera of the phone running it (Source → Camera), with camera switching and microphone audio.',
    ],
  },
  {
    version: '1.4.0',
    entries: [
      'Stream from OBS: the room owner can now send audio and video from OBS Studio 30 or newer over WHIP, with a per-room stream key in the Studio.',
      'Fixed: a user allowed to watch several streams at once could only watch one; viewer pages are now counted by account, not by IP.',
      'New: this changelog, shown once per visit until you choose "Don\'t show again", and the full history page (Changelog, in the header).',
    ],
  },
  {
    version: '1.3.0',
    entries: [
      'The studio shows who is watching: the viewer count opens a list of names.',
      'The player no longer stays black when the browser refuses autoplay: it falls back to muted playback and offers a click-to-play button.',
      'Signed-in users see the other public rooms on the Rooms tab again.',
      'Errors that silently left the page and the server out of sync are now retried and reported.',
    ],
  },
  {
    version: '1.2.0',
    entries: [
      'Bug reports carry technical details about the player (connection, video state, recent events); the admin can read and copy them.',
      'A bug-report button on the player page.',
    ],
  },
  {
    version: '1.0.0',
    entries: [
      'Bug reports: report a problem from any page, with an optional screenshot; admins manage them under Bug reports.',
      'The app version is shown in the header and attached to reports.',
    ],
  },
];

/** The release notes for a version, if there are any. */
export function releaseFor(version: string): Release | undefined {
  return CHANGELOG.find((r) => r.version === version);
}
