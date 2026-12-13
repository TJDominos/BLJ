import { createGameServer } from "@randseed/server-sdk";
import { royalBlackjackGameServer } from "./src/backend/royalBlackjackRoomServer";

const PORT = Number(process.env.PORT ?? 8080);
const configuredPlatformGameId = (process.env.RANDSEED_GAME_ID || "").trim();
if (configuredPlatformGameId) {
  process.env.RANDSEED_GAME_ID = configuredPlatformGameId;
} else {
  delete process.env.RANDSEED_GAME_ID;
}

const server = createGameServer(royalBlackjackGameServer, PORT);

server.once("listening", () => {
  console.log(
    `RandSeed Room Host Server (gameId: ${process.env.RANDSEED_GAME_ID || "unset"}) listening on port ${PORT}`
  );
});
