import { get } from "node:https";
import { google } from "googleapis";
import { setTimeout as delay } from "timers/promises";
import { loadSettings, saveSettings } from "./settings";

const PORT = 3847;

function createOAuth2Client() {
  return new google.auth.OAuth2(
    process.env.YOUTUBE_CLIENT_ID,
    process.env.YOUTUBE_CLIENT_SECRET,
    `http://localhost:${PORT}/auth/youtube/callback`,
  );
}

export function getAuthUrl(): string {
  const client = createOAuth2Client();
  return client.generateAuthUrl({
    access_type: "offline",
    scope: ["https://www.googleapis.com/auth/youtube"],
    prompt: "consent",
  });
}

export async function handleCallback(code: string): Promise<void> {
  const client = createOAuth2Client();
  const { tokens } = await client.getToken(code);
  client.setCredentials(tokens);

  const settings = loadSettings();
  settings.auth.youtube.accessToken = tokens.access_token || "";
  settings.auth.youtube.refreshToken =
    tokens.refresh_token || settings.auth.youtube.refreshToken || "";
  saveSettings(settings);
}

function getAuthedClient() {
  const settings = loadSettings();
  const client = createOAuth2Client();
  client.setCredentials({
    access_token: settings.auth.youtube.accessToken,
    refresh_token: settings.auth.youtube.refreshToken,
  });

  client.on("tokens", (tokens) => {
    const s = loadSettings();
    if (tokens.access_token) s.auth.youtube.accessToken = tokens.access_token;
    if (tokens.refresh_token)
      s.auth.youtube.refreshToken = tokens.refresh_token;
    saveSettings(s);
  });

  return client;
}

export interface BroadcastResult {
  videoId: string;
  channelId: string;
}

export async function createBroadcast(
  title: string,
  description: string,
  tags: string[],
  scheduledStartTime: string,
  privacyStatus: string,
): Promise<BroadcastResult> {
  const auth = getAuthedClient();
  const youtube = google.youtube({ version: "v3", auth });

  // Create the live broadcast
  const broadcastRes = await youtube.liveBroadcasts.insert({
    part: ["snippet", "status", "contentDetails"],
    requestBody: {
      snippet: {
        title,
        description,
        scheduledStartTime,
      },
      status: {
        privacyStatus,
        selfDeclaredMadeForKids: false,
      },
      contentDetails: {
        enableAutoStart: true,
        enableAutoStop: true,
      },
    },
  });

  const videoId = broadcastRes.data.id;
  if (!videoId) throw new Error("Broadcast created but no video ID returned");

  // Set tags on the video (tags aren't part of broadcast snippet)
  if (tags.length > 0) {
    const videoRes = await youtube.videos.list({
      part: ["snippet"],
      id: [videoId],
    });

    const currentSnippet = videoRes.data.items?.[0]?.snippet;
    await youtube.videos.update({
      part: ["snippet"],
      requestBody: {
        id: videoId,
        snippet: {
          title,
          description,
          tags,
          categoryId: currentSnippet?.categoryId || "20",
        },
      },
    });
  }

  // Get channel ID for Studio URL
  const channelRes = await youtube.channels.list({
    part: ["id"],
    mine: true,
  });
  const channelId = channelRes.data.items?.[0]?.id;
  if (!channelId) throw new Error("Could not retrieve channel ID");

  // Try to bind to an existing stream
  try {
    const streamsRes = await youtube.liveStreams.list({
      part: ["id"],
      mine: true,
    });

    const streamId = streamsRes.data.items?.[0]?.id;
    if (streamId) {
      await youtube.liveBroadcasts.bind({
        id: videoId,
        part: ["id"],
        streamId,
      });
    }
  } catch (err) {
    console.warn("Could not bind to default stream (non-fatal):", err);
  }

  return { videoId, channelId };
}

export function liveChatUrl(videoId: string): string {
  return `https://www.youtube.com/live_chat?is_popout=1&v=${encodeURIComponent(videoId)}`;
}

async function chatPageIsReady(videoId: string, timeout: number): Promise<boolean> {
  // YouTube can return HTTP 200 with an error page. Check for the chat itself.
  return new Promise((resolve, reject) => {
    const request = get(liveChatUrl(videoId), {
      signal: AbortSignal.timeout(timeout),
      maxHeaderSize: 128 * 1024,
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
      },
    }, (response) => {
      response.on("error", reject);
      if (response.statusCode !== 200) {
        response.resume();
        resolve(false);
        return;
      }

      let html = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { html += chunk; });
      response.on("end", () => resolve(/"liveChatRenderer"\s*:/.test(html)));
    });
    request.on("error", reject);
  });
}

export async function waitForLiveChat(videoId: string): Promise<boolean> {
  const yt = google.youtube({ version: "v3", auth: getAuthedClient() });
  const deadline = Date.now() + 120_000;
  let liveChatId: string | null | undefined;

  let privacy: string | null | undefined;

  while (Date.now() < deadline) {
    const options = { timeout: Math.min(10_000, deadline - Date.now()), retry: false };
    try {
      if (!liveChatId) {
        const broadcast = await yt.liveBroadcasts.list({
          id: [videoId],
          part: ["snippet", "status"],
          fields: "items(snippet/liveChatId,status/privacyStatus)",
        }, options);
        const item = broadcast.data.items?.[0];
        privacy = item?.status?.privacyStatus;
        liveChatId = item?.snippet?.liveChatId;
      }

      if (liveChatId && privacy !== "private") {
        if (await chatPageIsReady(videoId, options.timeout)) return true;
      } else if (liveChatId) {
        // A private chat needs the owner's session. Probe it with channel OAuth.
        // A new chat can have an ID before it accepts reads. An empty chat is ready.
        await yt.liveChatMessages.list({
          liveChatId,
          part: ["id"],
          fields: "kind",
        }, options);
        return true;
      }
    } catch (err) {
      const status = (err as { response?: { status?: number } }).response?.status;
      if (status !== 404 && status !== 429 && !(status && status >= 500)) {
        throw err;
      }
    }

    await delay(Math.min(5_000, deadline - Date.now()));
  }
  return false;
}

export async function addToPlaylist(
  videoId: string,
  playlistId: string,
): Promise<void> {
  const auth = getAuthedClient();
  const yt = google.youtube({ version: "v3", auth });
  await yt.playlistItems.insert({
    part: ["snippet"],
    requestBody: {
      snippet: {
        playlistId,
        resourceId: { kind: "youtube#video", videoId },
      },
    },
  });
}

export async function listPlaylists(): Promise<
  Array<{ id: string; title: string }>
> {
  const auth = getAuthedClient();
  const yt = google.youtube({ version: "v3", auth });
  const items: Array<{ id: string; title: string }> = [];
  let pageToken: string | undefined;

  do {
    const res = await yt.playlists.list({
      part: ["snippet"],
      mine: true,
      maxResults: 50,
      pageToken,
    });
    for (const item of res.data.items || []) {
      if (item.id && item.snippet?.title) {
        items.push({ id: item.id, title: item.snippet.title });
      }
    }
    pageToken = res.data.nextPageToken || undefined;
  } while (pageToken);

  return items;
}
