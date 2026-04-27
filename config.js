import fs from "fs";
import path from "path";

export const translationTable = {
  4: "Token KSM",
  "Token KSM": 4,
  14: "Token BNC",
  "Token BNC": 14,
  15: "Token VKSM",
  "Token VKSM": 15,
  16: "Token VSKSM",
  "Token VSKSM": 16,
  26: "Token ZLK",
  "Token ZLK": 26,
  31: "ForeignAsset 0",
  "ForeignAsset 0": 31,
};

export const tokenDecimals = {
  0: 18,
  4: 12,
  7: 10,
  11: 12,
  14: 12,
  15: 12,
  16: 12,
  26: 18,
  "ForeignAsset 0": 10,
  "ForeignAsset 12": 18,
  "Token BNC": 12,
  "Token KAR": 12,
  "Token KSM": 12,
  "Token KUSD": 12,
  "Token LKSM": 12,
  "Token PHA": 12,
};

export const runtimeConfig = {
  karWsEndpoints: [
    "wss://karura-rpc-1.aca-api.network",
    "wss://karura.api.onfinality.io/public-ws",
    "wss://karura-rpc-2.aca-api.network",
  ],
  karDexEndpoint: "wss://karura-rpc-0.aca-api.network",
  ksmPriceUrl:
    "https://api.coingecko.com/api/v3/simple/price?ids=kusama&vs_currencies=usd",
  mgxWsEndpoint: "wss://kusama-archive.mangata.online",
  minProfitUsd: "0.5",
  slackToken: process.env.SLACK_BOT_TOKEN ?? "",
  slackChannel: process.env.SLACK_CHANNEL_ID ?? "",
};

const readRequiredFile = (filePath) => {
  return fs.readFileSync(filePath, "utf8").trim();
};

export const loadCredentials = (manifestPath) => {
  const resolvedManifestPath = path.resolve(manifestPath.trim());
  const manifestDirectory = path.dirname(resolvedManifestPath);
  const [mgxAddressFile, karAddressFile, mgxPhraseFile, polkadotUserJson, karPasswordFile] =
    readRequiredFile(resolvedManifestPath).split(/\s+/);

  return {
    karAddress: readRequiredFile(path.resolve(manifestDirectory, karAddressFile)),
    karPassword: readRequiredFile(path.resolve(manifestDirectory, karPasswordFile)),
    mgxAddress: readRequiredFile(path.resolve(manifestDirectory, mgxAddressFile)),
    mgxPhrase: readRequiredFile(path.resolve(manifestDirectory, mgxPhraseFile)),
    polkadotUserJson: path.resolve(manifestDirectory, polkadotUserJson),
  };
};
