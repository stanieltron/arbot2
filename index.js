import {
  maxFrontRunAmount,
  expectedProfit,
  amountOut,
  amountOutNoFee,
  amountIn,
} from "./helpfns/mathFns.js";
import { BigNumber as bn } from "BigNumber.js";
import { Mangata } from "@mangata-finance/sdk";
import { Keyring } from "@polkadot/keyring";
import { log } from "./log.js";
import axios from "axios";
import fs from "fs";
import { options } from "@acala-network/api";
import { ApiPromise, WsProvider } from "@polkadot/api";
import prompt from "prompt";
import {
  loadCredentials,
  runtimeConfig,
  tokenDecimals,
  translationTable,
} from "./config.js";

let tokensWeHaveByExchange = {};
let tokenPairs = {};
let accounts = {};
let inTrade = false;
let karAddress = "";
let mgxAddress = "";
let mgxPhrase = "";
let polkadotUserJson = "";
let karPassword = "";
const minProfitUsd = new bn(runtimeConfig.minProfitUsd);
const stringBuffer = {};

async function slack(message) {
  if (!runtimeConfig.slackToken || !runtimeConfig.slackChannel) {
    return;
  }

  await axios.post(
    "https://slack.com/api/chat.postMessage",
    {
      channel: runtimeConfig.slackChannel,
      text: message,
    },
    { headers: { authorization: `Bearer ${runtimeConfig.slackToken}` } }
  );
}

const main = async () => {
  prompt.start();

  const input = await prompt.get("x");
  const credentials = loadCredentials(input.x.toString());
  mgxAddress = credentials.mgxAddress;
  karAddress = credentials.karAddress;
  mgxPhrase = credentials.mgxPhrase;
  polkadotUserJson = credentials.polkadotUserJson;
  karPassword = credentials.karPassword;

  console.log("***********************************")
  console.log("***********************************")
  console.log("load start", new Date().toISOString());
  let exchangeDatas = {}
  exchangeDatas["MGX"] = {}
  exchangeDatas["KAR"] = {}

  const loadedDex = await Promise.all([loadExchange_MGX(), loadExchange_KAR()])
  let mgxData = loadedDex[0]
  let karData = loadedDex[1]

  tokenPairs["KAR"] = karData.tokenPairs
  tokensWeHaveByExchange["KAR"] = karData.tokensWeHaveByExchange
  let karApi = karData.api

  tokenPairs["MGX"] = mgxData.tokenPairs
  tokensWeHaveByExchange["MGX"] = mgxData.tokensWeHaveByExchange
  let mgxApi = mgxData.api
  let mgxInstance = mgxData.instance

  exchangeDatas["MGX"]["instance"] = mgxInstance
  exchangeDatas["MGX"]["api"] = mgxApi
  exchangeDatas["KAR"]["api"] = karApi

  let str = JSON.stringify(tokenPairs, null, 4);
  console.log(str);
  str = JSON.stringify(tokensWeHaveByExchange, null, 4);
  console.log(str);
  console.log("load end", new Date().toISOString());

  let ksmPrice = (await axios.get(runtimeConfig.ksmPriceUrl)).data.kusama.usd

  console.log("***********************************")
  console.log("KSM price powered by coingecko")
  console.log("KSM PRICE ", ksmPrice)
  console.log("***********************************")
  console.log("***********************************")
  const [provider1, provider2, provider3] = runtimeConfig.karWsEndpoints.map(
    (endpoint) => new WsProvider(endpoint)
  );
  await Promise.all(
    [provider1, provider2, provider3].map((provider) =>
      ApiPromise.create(options({ provider }))
    )
  );

  const keyringMGX = await new Keyring({ type: "sr25519" });
  const account = await keyringMGX.addFromMnemonic(mgxPhrase);
  accounts["MGX"] = account

  const jsonContent = JSON.parse(
    fs.readFileSync(polkadotUserJson, { encoding: "utf8", flag: "r" })
  );
  const keyringKAR = new Keyring({ type: "sr25519" });
  const myAccKAR = keyringKAR.createFromJson(jsonContent);
  keyringKAR.addPair(myAccKAR);
  keyringKAR.pairs[0].decodePkcs8(karPassword);
  accounts["KAR"] = myAccKAR
  await timeoutPromise(1000);

  console.log("exchanges loaded", new Date().toISOString())

  var oldBlockNumKar = await getBlockNumber(karApi)
  var oldBlockNumMgx = await getBlockNumber(mgxApi)
  function compare(a, b) {
    if (a.tip < b.tip) {
      return -1;
    }
    if (a.tip > b.tip) {
      return 1;
    }
    return 0;
  }

  const tokenPairUpdaterKAR = await karApi.rpc.chain.subscribeNewHeads(async (header) => {

    let newBlockTime = new Date().toISOString()
    console.log(new Date().toISOString(), `XXXXXXXXXXXXXXX   KAR is at block: #${header.number}`);

    const updatedDexTokenPairs = await updateDexPairsOnline("KAR", mgxInstance, karApi)
    tokenPairs["KAR"] = updatedDexTokenPairs
    oldBlockNumKar = header.number
    let n = 0

    let arbFound = false
    if (!inTrade) {
      arbFound = await checkOpportunity2(tokensWeHaveByExchange, tokenPairs, ksmPrice, exchangeDatas, accounts, "dex")
      if (!arbFound) {
        arbFound = await checkOpportunity3(tokensWeHaveByExchange, tokenPairs, ksmPrice, exchangeDatas, accounts, "dex")
        if (!arbFound) {
          arbFound = await checkOpportunity4(tokensWeHaveByExchange, tokenPairs, ksmPrice, exchangeDatas, accounts, "dex")
        }
      }
    }

    while ((new bn(oldBlockNumKar.toString())).isEqualTo(new bn(header.number.toString()))) {

      if (!inTrade) {
        n++
        let futureTokenPairs = JSON.parse(JSON.stringify(tokenPairs));
        let ignoreBlock = false

        let extrinsics = await karApi.rpc.author
          .pendingExtrinsics()
          .catch((error) => {
            console.log(
              new Date().toISOString() + " " + "api" + "kar" + "disconnected"
            );
          });

        if (extrinsics.length > 1 && extrinsics.length < 6) {
          let sorted = [...extrinsics]
          sorted.sort(compare)

          for (let i = 0; i < sorted.length; i++) {
            let tx = sorted[i]
            if (!inTrade) {
              let txMethod = tx.method.method
              if (txMethod == "swapWithExactSupply" || txMethod == "twoSwapExactTarget") {

                console.log(new Date().toISOString(), "exchange: ", "KAR", " trade tx incomming", i, n)

                console.log("args: ", tx.method.args.toString())
                const simSwapChange = await simSwapReserveChange(exchangeDatas, "KAR", futureTokenPairs, tx)
                futureTokenPairs = JSON.parse(JSON.stringify(simSwapChange.tokenPairs));

                if (simSwapChange.ignoreBlock) {
                  ignoreBlock = true
                }
              }
            }
          }
          if (!ignoreBlock) {
            arbFound = await checkOpportunity2(tokensWeHaveByExchange, tokenPairs, ksmPrice, exchangeDatas, accounts, "txpool")
            if (!arbFound) {
              arbFound = await checkOpportunity3(tokensWeHaveByExchange, tokenPairs, ksmPrice, exchangeDatas, accounts, "txpool")
              if (!arbFound) {
                arbFound = await checkOpportunity4(tokensWeHaveByExchange, tokenPairs, ksmPrice, exchangeDatas, accounts, "txpool")
              }
            }
          }
          if (arbFound) {
            let logString = new Date().toISOString() + "," +
              newBlockTime + "," +
              extrinsics.length

            log(logString)
          }
        }
      }
      await timeoutPromise(1000)
    }
  });

  const tokenPairUpdaterMGX = await mgxApi.rpc.chain.subscribeNewHeads(async (header) => {

    const updatedDexTokenPairs = await updateDexPairsOnline("MGX", mgxInstance, karApi)
    console.log(new Date().toISOString(), `XXXXXXXXXXXXXXX   MGX is at block: #${header.number}`);
    tokenPairs["MGX"] = updatedDexTokenPairs
    let arbFound = false
    oldBlockNumMgx = header.number
    let n = 0

    if (!inTrade) {
      arbFound = await checkOpportunity2(tokensWeHaveByExchange, tokenPairs, ksmPrice, exchangeDatas, accounts, "dex")
      if (!arbFound) {
        arbFound = await checkOpportunity3(tokensWeHaveByExchange, tokenPairs, ksmPrice, exchangeDatas, accounts, "dex")
        if (!arbFound) {
          arbFound = await checkOpportunity4(tokensWeHaveByExchange, tokenPairs, ksmPrice, exchangeDatas, accounts, "dex")
        }
      }
    }
    while ((new bn(oldBlockNumMgx.toString())).isEqualTo(new bn(header.number.toString()))) {

      if (!inTrade) {
        n++
        let arbFound = false
        let futureTokenPairs = JSON.parse(JSON.stringify(tokenPairs));
        let ignoreBlock = false

        let extrinsics = await mgxApi.rpc.author
          .pendingExtrinsics()
          .catch((error) => {
            console.log(
              new Date().toISOString() + " " + "api" + "mgx" + "disconnected"
            );
          });

        if (extrinsics.length > 0) {
          for (let i = 0; i < extrinsics.length; i++) {
            let tx = extrinsics[i]
            console.log("mgx", tx.method.method)
            if (!inTrade) {
              let txMethod = tx.method.method
              if (txMethod == "sellAsset" || txMethod == "buyAsset") {

                console.log(new Date().toISOString(), "exchange: ", "MGX", " trade tx incomming", i, n)

                console.log("args: ", tx.method.args.toString())
                const simSwapChange = await simSwapReserveChange(exchangeDatas, "MGX", futureTokenPairs, tx)
                futureTokenPairs = JSON.parse(JSON.stringify(simSwapChange.tokenPairs));

                if (simSwapChange.ignoreBlock) {
                  ignoreBlock = true
                }
              }
            }
          }
          arbFound = await checkOpportunity2(tokensWeHaveByExchange, tokenPairs, ksmPrice, exchangeDatas, accounts, "txpool")
          if (!arbFound) {
            arbFound = await checkOpportunity3(tokensWeHaveByExchange, tokenPairs, ksmPrice, exchangeDatas, accounts, "txpool")
            if (!arbFound) {
              arbFound = await checkOpportunity4(tokensWeHaveByExchange, tokenPairs, ksmPrice, exchangeDatas, accounts, "txpool")
            }
          }
        }
      }

      await timeoutPromise(1000)
    }

  });

  console.log("initial check")
  console.log("checkOpportunity2 initial", initOppFound)
  if (!inTrade) {
    var initOppFound = await checkOpportunity2(tokensWeHaveByExchange, tokenPairs, ksmPrice, exchangeDatas, accounts, "dex")
    if (!initOppFound) {
      console.log("checkOpportunity3 initial", initOppFound)
      initOppFound = await checkOpportunity3(tokensWeHaveByExchange, tokenPairs, ksmPrice, exchangeDatas, accounts, "dex")
      if (!initOppFound) {
        console.log("checkOpportunity4 initial", initOppFound)
        initOppFound = await checkOpportunity4(tokensWeHaveByExchange, tokenPairs, ksmPrice, exchangeDatas, accounts, "dex")
      }
    }
  }
}
console.log("initial check")

const checkOpportunity2 = async (tokensWeHaveByExchange, tokenPairsIn, ksmPrice, exchangeDatas, accounts, source) => {

  let oppFound = false
  let token1amount = new bn(1)
  let n = 0
  mainLoop:
  for (const exchange1 in tokenPairsIn) {
    for (let token1 in tokenPairsIn[exchange1]) {
      for (const token2 in tokenPairsIn[exchange1][token1]) {
        secondJumpLoop:
        for (const exchange2 in tokensWeHaveByExchange) {
          for (const token3 in tokenPairsIn[exchange2][token2]) {
            if (token3 == token1) {
              thirdJumpLoop:

              n++

              let token2amount = token1amount * tokenPairsIn[exchange1][token1][token2][1] / tokenPairsIn[exchange1][token1][token2][0]
              let token3amount = token2amount * tokenPairsIn[exchange2][token2][token3][1] / tokenPairsIn[exchange2][token2][token3][0]

              let result = token3amount > token1amount ? "GOOD" : "BAD"

              if (result == "GOOD") {

                let ourSwapResult = await amountCheck2jump(token1, token2, exchange1, exchange2, tokenPairsIn, tokensWeHaveByExchange, 27)
                let maxSwapOur = ourSwapResult.amounts[0]
                let maxProfitOur = ourSwapResult.profit
                let profitUsd = convertToUsd(token1, maxProfitOur, tokenPairsIn, exchange1, ksmPrice)
                let exchanges = [exchange1, exchange2]
                let tokens = [token1, token2, token3]
                let amounts = ourSwapResult.amounts
                let fee = computeFees(exchanges, tokenPairsIn, ksmPrice)
                profitUsd = profitUsd.minus(fee)
                let lostOpportunity = ourSwapResult.lostOpportunity

                if (profitUsd.isGreaterThan(minProfitUsd)) {
                  console.log("----------------------------------------------------------")
                  console.log("SOURCE", source)
                  console.log(n, " | ", token1, " | ", token2, " | ", token3, " | ", token4, "    ", exchange1, exchange2, exchange3, "    ", token4amount, "   ", result)
                  console.log("our amount ", tokensWeHaveByExchange[exchange1][token1] / (10 ** tokenDecimals[token1]), " best amount to swap ", maxSwapOur / (10 ** tokenDecimals[token1]), "exp profit", maxProfitOur / (10 ** tokenDecimals[token1]), token1, "   exp profit USD", profitUsd,)
                  if (lostOpportunity) {
                    console.log("++++++++++++++LOST OPP+++++++++++++++++++")
                  }
                  console.log("reserves as in swap", ourSwapResult.reserves)
                  let reservesBefore = [
                    tokenPairs[exchange1][token1][token2][0], tokenPairs[exchange1][token1][token2][1],
                    tokenPairs[exchange2][token2][token3][0], tokenPairs[exchange2][token2][token3][1],

                  ]
                  console.log("reserves before", reservesBefore)
                  console.log("----------------------------------------------------------")

                  if (!lostOpportunity) {
                    oppFound = true
                    console.log(new Date().toISOString(), "intrade on")
                    inTrade = true
                    let token1Before = new bn(0)

                    for (let exchange in tokensWeHaveByExchange) {
                      if (tokensWeHaveByExchange[exchange][token1]) {
                        token1Before = token1Before.plus(new bn(tokensWeHaveByExchange[exchange][token1]))
                      }
                    }

                    console.log("token1Before", token1Before)

                    const swap = await doSwap(exchanges, exchangeDatas, tokens, amounts, accounts, source)
                    console.log(swap)

                    const wait = await waitForNewBlock(exchangeDatas["MGX"]["api"], 1)

                    let token1After = await getOurTokenAmount(token1, exchangeDatas, tokenPairsIn)
                    let token2After = await getOurTokenAmount(token2, exchangeDatas, tokenPairsIn)

                    let token1AfterTotal = new bn(0)
                    let token2AfterTotal = new bn(0)

                    for (let exchange in tokensWeHaveByExchange) {
                      token1AfterTotal = token1AfterTotal.plus(token1After[exchange])
                    }
                    for (let exchange in tokensWeHaveByExchange) {
                      token2AfterTotal = token2AfterTotal.plus(token2After[exchange])
                    }

                    console.log("token1After", token1After["MGX"], token1After["KAR"])
                    console.log("token2After", token2After["MGX"], token2After["KAR"])

                    tokensWeHaveByExchange["MGX"][token1] = token1After["MGX"]
                    tokensWeHaveByExchange["KAR"][token1] = token1After["KAR"]
                    tokensWeHaveByExchange["MGX"][token2] = token2After["MGX"]
                    tokensWeHaveByExchange["KAR"][token2] = token2After["KAR"]

                    let profit = token1AfterTotal.minus(token1Before)
                    let profitUSD = convertToUsd(token1, profit, tokenPairsIn, exchange1, ksmPrice).decimalPlaces(4)
                    let t1diff = token1AfterTotal.minus(token1Before)
                    let t2diff = token2AfterTotal.minus(token2Before)

                    console.log("token1 ", token1Before, token1AfterTotal, t1diff)
                    console.log("token2 ", token2Before, token2AfterTotal, t2diff)

                    console.log("profit in token", profit, token1)
                    console.log("profitUSD", profitUSD)

                    let txOk = false
                    if (swap[0] == true && swap[1] == true && swap[2] == true) {
                      txOk = true
                    }

                    let slackString = "ARBOT PROFIT " + toPlainString(profitUSD) + " USD    " + " token " + token1 + " " + profit + "\n" +
                      "txMGX" + swap[0] + "\n" +
                      "txKAR" + swap[1] + "\n" +
                      "txMGX 1" + swap[2] + "\n" +
                      token1 + " | " + token2 + "    " + exchange1 + " " + exchange2

                    slack(slackString)

                    inTrade = false
                    break mainLoop
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  return oppFound
}

const checkOpportunity3 = async (tokensWeHaveByExchange, tokenPairsIn, ksmPrice, exchangeDatas, accounts, source) => {

  let oppFound = false
  let token1amount = new bn(1)
  let n = 0
  mainLoop:
  for (const exchange1 in tokenPairsIn) {
    for (let token1 in tokenPairsIn[exchange1]) {
      for (const token2 in tokenPairsIn[exchange1][token1]) {
        secondJumpLoop:
        for (const exchange2 in tokensWeHaveByExchange) {
          for (const token3 in tokenPairsIn[exchange2][token2]) {
            if (token3 != token1) {
              thirdJumpLoop:
              for (const exchange3 in tokensWeHaveByExchange) {
                for (const token4 in tokenPairsIn[exchange3][token3]) {
                  if (token4 == token1) {

                    n++

                    let token2amount = token1amount * tokenPairsIn[exchange1][token1][token2][1] / tokenPairsIn[exchange1][token1][token2][0]
                    let token3amount = token2amount * tokenPairsIn[exchange2][token2][token3][1] / tokenPairsIn[exchange2][token2][token3][0]
                    let token4amount = token3amount * tokenPairsIn[exchange3][token3][token4][1] / tokenPairsIn[exchange3][token3][token4][0]
                    let result = token4amount > token1amount ? "GOOD" : "BAD"

                    if (result == "GOOD") {

                      let ourSwapResult = await amountCheck3jump(token1, token2, token3, exchange1, exchange2, exchange3, tokenPairsIn, tokensWeHaveByExchange, 27)
                      let maxSwapOur = ourSwapResult.amounts[0]
                      let maxProfitOur = ourSwapResult.profit
                      let profitUsd = convertToUsd(token1, maxProfitOur, tokenPairsIn, exchange1, ksmPrice)
                      let exchanges = [exchange1, exchange2, exchange3]
                      let tokens = [token1, token2, token3, token4]
                      let amounts = ourSwapResult.amounts
                      let fee = computeFees(exchanges, tokenPairsIn, ksmPrice)
                      profitUsd = profitUsd.minus(fee)
                      let lostOpportunity = ourSwapResult.lostOpportunity

                      if (profitUsd.isGreaterThan(minProfitUsd)) {
                        console.log("----------------------------------------------------------")
                        console.log("SOURCE", source)
                        console.log(n, " | ", token1, " | ", token2, " | ", token3, " | ", token4, "    ", exchange1, exchange2, exchange3, "    ", token4amount, "   ", result)
                        console.log("our amount ", tokensWeHaveByExchange[exchange1][token1] / (10 ** tokenDecimals[token1]), " best amount to swap ", maxSwapOur / (10 ** tokenDecimals[token1]), "exp profit", maxProfitOur / (10 ** tokenDecimals[token1]), token1, "   exp profit USD", profitUsd,)
                        if (lostOpportunity) {
                          console.log("++++++++++++++LOST OPP+++++++++++++++++++")
                        }
                        console.log("reserves as in swap", ourSwapResult.reserves)
                        let reservesBefore = [
                          tokenPairs[exchange1][token1][token2][0], tokenPairs[exchange1][token1][token2][1],
                          tokenPairs[exchange2][token2][token3][0], tokenPairs[exchange2][token2][token3][1],
                          tokenPairs[exchange3][token3][token4][0], tokenPairs[exchange3][token3][token4][1],
                        ]
                        console.log("reserves before", reservesBefore)
                        console.log("----------------------------------------------------------")

                        if (!lostOpportunity) {
                          oppFound = true
                          console.log(new Date().toISOString(), "intrade on")
                          inTrade = true
                          let token1Before = new bn(0)
                          let token2Before = new bn(0)
                          let token3Before = new bn(0)

                          for (let exchange in tokensWeHaveByExchange) {
                            if (tokensWeHaveByExchange[exchange][token1]) {
                              token1Before = token1Before.plus(new bn(tokensWeHaveByExchange[exchange][token1]))
                            }
                          }
                          for (let exchange in tokensWeHaveByExchange) {
                            if (tokensWeHaveByExchange[exchange][token2]) {
                              token2Before = token2Before.plus(new bn(tokensWeHaveByExchange[exchange][token2]))
                            }
                          }
                          for (let exchange in tokensWeHaveByExchange) {
                            if (tokensWeHaveByExchange[exchange][token3]) {
                              token3Before = token3Before.plus(new bn(tokensWeHaveByExchange[exchange][token3]))
                            }
                          }

                          console.log("token1Before", token1Before)
                          console.log("token2Before", token2Before)
                          console.log("token3Before", token3Before)

                          let tokensForConversion = [token1, token2, token3]
                          let tokenAmountsForConversion = getTokensAmountsOffline(tokensForConversion, exchangeDatas, tokensWeHaveByExchange)
                          let tokensValueBefore = getTokensUSDValue(tokenAmountsForConversion, tokenPairs, ksmPrice)

                          const swap = await doSwap(exchanges, exchangeDatas, tokens, amounts, accounts, source)
                          console.log(swap)
                          const wait = await waitForNewBlock(exchangeDatas["MGX"]["api"], 1)

                          let token1After = await getOurTokenAmount(token1, exchangeDatas, tokenPairsIn)
                          let token2After = await getOurTokenAmount(token2, exchangeDatas, tokenPairsIn)
                          let token3After = await getOurTokenAmount(token3, exchangeDatas, tokenPairsIn)

                          let token1AfterTotal = new bn(0)
                          let token2AfterTotal = new bn(0)
                          let token3AfterTotal = new bn(0)

                          for (let exchange in tokensWeHaveByExchange) {
                            token1AfterTotal = token1AfterTotal.plus(token1After[exchange])
                          }
                          for (let exchange in tokensWeHaveByExchange) {
                            token2AfterTotal = token2AfterTotal.plus(token2After[exchange])
                          }
                          for (let exchange in tokensWeHaveByExchange) {
                            token3AfterTotal = token3AfterTotal.plus(token3After[exchange])
                          }

                          console.log("token1After", token1After["MGX"], token1After["KAR"])
                          console.log("token2After", token2After["MGX"], token2After["KAR"])
                          console.log("token3After", token3After["MGX"], token3After["KAR"])

                          tokensWeHaveByExchange["MGX"][token1] = token1After["MGX"]
                          tokensWeHaveByExchange["KAR"][token1] = token1After["KAR"]
                          tokensWeHaveByExchange["MGX"][token2] = token2After["MGX"]
                          tokensWeHaveByExchange["KAR"][token2] = token2After["KAR"]
                          tokensWeHaveByExchange["MGX"][token3] = token3After["MGX"]
                          tokensWeHaveByExchange["KAR"][token3] = token3After["KAR"]

                          let profit = token1AfterTotal.minus(token1Before)
                          let profitUSD = convertToUsd(token1, profit, tokenPairsIn, exchange1, ksmPrice).decimalPlaces(4)
                          let t1diff = token1AfterTotal.minus(token1Before)
                          let t2diff = token2AfterTotal.minus(token2Before)
                          let t3diff = token3AfterTotal.minus(token3Before)

                          console.log("token1 ", token1Before, token1AfterTotal, t1diff)
                          console.log("token2 ", token2Before, token2AfterTotal, t2diff)
                          console.log("token3 ", token3Before, token3AfterTotal, t3diff)

                          console.log("profit in token", profit, token1)
                          console.log("profitUSD", profitUSD)

                          let txOk = false
                          if (swap[0] == true && swap[1] == true && swap[2] == true) {
                            txOk = true
                          }

                          let slackString = "ARBOT PROFIT " + toPlainString(profitUSD) + " USD    " + " token " + token1 + " " + profit + "\n" +
                            "txMGX" + swap[0] + "\n" +
                            "txKAR" + swap[1] + "\n" +
                            "txMGX 1" + swap[2] + "\n" +
                            token1 + " | " + token2 + " | " + token3 + " | " + token4 + "    " + exchange1 + " " + exchange2 + " " + exchange3
                          slack(slackString)

                          inTrade = false
                          break mainLoop
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  return oppFound
}

const checkOpportunity4 = async (tokensWeHaveByExchange, tokenPairsIn, ksmPrice, exchangeDatas, accounts, source) => {

  let oppFound = false
  let token1amount = new bn(1)
  let n = 0
  mainLoop:
  for (const exchange1 in tokenPairsIn) {
    for (let token1 in tokenPairsIn[exchange1]) {
      for (const token2 in tokenPairsIn[exchange1][token1]) {
        secondJumpLoop:
        for (const exchange2 in tokensWeHaveByExchange) {
          for (const token3 in tokenPairsIn[exchange2][token2]) {
            if (token3 != token1) {
              thirdJumpLoop:
              for (const exchange3 in tokensWeHaveByExchange) {
                for (const token4 in tokenPairsIn[exchange3][token3]) {
                  if (token4 != token1 && token4 != token2) {

                    for (const exchange4 in tokensWeHaveByExchange) {
                      for (const token5 in tokenPairsIn[exchange4][token4]) {

                        if (token5 == token1) {
                          n++

                          let token2amount = token1amount * tokenPairsIn[exchange1][token1][token2][1] / tokenPairsIn[exchange1][token1][token2][0]
                          let token3amount = token2amount * tokenPairsIn[exchange2][token2][token3][1] / tokenPairsIn[exchange2][token2][token3][0]
                          let token4amount = token3amount * tokenPairsIn[exchange3][token3][token4][1] / tokenPairsIn[exchange3][token3][token4][0]
                          let token5amount = token4amount * tokenPairsIn[exchange4][token4][token5][1] / tokenPairsIn[exchange4][token4][token5][0]
                          let result = token5amount > token1amount ? "GOOD" : "BAD"

                          if (result == "GOOD") {

                            let ourSwapResult = await amountCheck4jump(token1, token2, token3, token4, exchange1, exchange2, exchange3, exchange4, tokenPairs, tokensWeHaveByExchange, 27)
                            let maxSwapOur = ourSwapResult.amounts[0]
                            let maxProfitOur = ourSwapResult.profit
                            let profitUsd = convertToUsd(token1, maxProfitOur, tokenPairsIn, exchange1, ksmPrice)
                            let exchanges = [exchange1, exchange2, exchange3, exchange4]
                            let tokens = [token1, token2, token3, token4, token5]
                            let amounts = ourSwapResult.amounts
                            let fee = computeFees(exchanges, tokenPairsIn, ksmPrice)
                            profitUsd = profitUsd.minus(fee)
                            let lostOpportunity = ourSwapResult.lostOpportunity

                            if (profitUsd.isGreaterThan(minProfitUsd)) {
                              console.log("----------------------------------------------------------")
                              console.log("SOURCE", source)
                              console.log(n, " | ", token1, " | ", token2, " | ", token3, " | ", token4, " | ", token5, "    ", exchange1, exchange2, exchange3, exchange4, "    ", token5amount, "   ", result)

                              console.log("our amount ", tokensWeHaveByExchange[exchange1][token1] / (10 ** tokenDecimals[token1]), " best amount to swap ", maxSwapOur / (10 ** tokenDecimals[token1]), "exp profit", maxProfitOur / (10 ** tokenDecimals[token1]), token1, "   exp profit USD", profitUsd,)
                              if (ourSwapResult.lostOpportunity && new bn(ourSwapResult.maxProfit).isGreaterThan(new bn(100000000000))) {
                                console.log("++++++++++++++LOST OPP+++++++++++++++++++")
                              }
                              console.log("reserves as in swap", ourSwapResult.reserves)
                              let reservesBefore = [
                                tokenPairs[exchange1][token1][token2][0], tokenPairs[exchange1][token1][token2][1],
                                tokenPairs[exchange2][token2][token3][0], tokenPairs[exchange2][token2][token3][1],
                                tokenPairs[exchange3][token3][token4][0], tokenPairs[exchange3][token3][token4][1],
                                tokenPairs[exchange4][token4][token5][0], tokenPairs[exchange4][token4][token5][1]
                              ]
                              console.log("reserves before", reservesBefore)
                              console.log(inTrade, lostOpportunity, oppFound)
                              console.log("----------------------------------------------------------")

                              if (!lostOpportunity) {
                                oppFound = true
                                console.log(new Date().toISOString(), "intrade on")
                                inTrade = true
                                let token1Before = new bn(0)
                                let token2Before = new bn(0)
                                let token3Before = new bn(0)
                                let token4Before = new bn(0)
                                for (let exchange in tokensWeHaveByExchange) {
                                  if (tokensWeHaveByExchange[exchange][token1]) {
                                    token1Before = token1Before.plus(new bn(tokensWeHaveByExchange[exchange][token1]))
                                  }
                                }
                                for (let exchange in tokensWeHaveByExchange) {
                                  if (tokensWeHaveByExchange[exchange][token2]) {
                                    token2Before = token2Before.plus(new bn(tokensWeHaveByExchange[exchange][token2]))
                                  }
                                }
                                for (let exchange in tokensWeHaveByExchange) {
                                  if (tokensWeHaveByExchange[exchange][token3]) {
                                    token3Before = token3Before.plus(new bn(tokensWeHaveByExchange[exchange][token3]))
                                  }
                                }
                                for (let exchange in tokensWeHaveByExchange) {
                                  if (tokensWeHaveByExchange[exchange][token4]) {
                                    token4Before = token4Before.plus(new bn(tokensWeHaveByExchange[exchange][token4]))
                                  }
                                }
                                console.log("token1Before", token1Before)
                                console.log("token2Before", token2Before)
                                console.log("token3Before", token3Before)
                                console.log("token4Before", token4Before)

                                let tokensForConversion = [token1, token2, token3, token4]
                                let tokenAmountsForConversion = getTokensAmountsOffline(tokensForConversion, exchangeDatas, tokensWeHaveByExchange)
                                let tokensValueBefore = getTokensUSDValue(tokenAmountsForConversion, tokenPairs, ksmPrice)
                                const swap = await doSwap(exchanges, exchangeDatas, tokens, amounts, accounts, source)
                                console.log(swap)
                                const wait = await waitForNewBlock(exchangeDatas["MGX"]["api"], 1)

                                let token1After = await getOurTokenAmount(token1, exchangeDatas, tokenPairsIn)
                                let token2After = await getOurTokenAmount(token2, exchangeDatas, tokenPairsIn)
                                let token3After = await getOurTokenAmount(token3, exchangeDatas, tokenPairsIn)
                                let token4After = await getOurTokenAmount(token4, exchangeDatas, tokenPairsIn)

                                let token1AfterTotal = new bn(0)
                                let token2AfterTotal = new bn(0)
                                let token3AfterTotal = new bn(0)
                                let token4AfterTotal = new bn(0)
                                for (let exchange in tokensWeHaveByExchange) {
                                  token1AfterTotal = token1AfterTotal.plus(token1After[exchange])
                                }
                                for (let exchange in tokensWeHaveByExchange) {
                                  token2AfterTotal = token2AfterTotal.plus(token2After[exchange])
                                }
                                for (let exchange in tokensWeHaveByExchange) {
                                  token3AfterTotal = token3AfterTotal.plus(token3After[exchange])
                                }
                                for (let exchange in tokensWeHaveByExchange) {
                                  token4AfterTotal = token4AfterTotal.plus(token4After[exchange])
                                }
                                console.log("token1After", token1After["MGX"], token1After["KAR"])
                                console.log("token2After", token2After["MGX"], token2After["KAR"])
                                console.log("token3After", token3After["MGX"], token3After["KAR"])
                                console.log("token4After", token4After["MGX"], token4After["KAR"])

                                tokensWeHaveByExchange["MGX"][token1] = token1After["MGX"]
                                tokensWeHaveByExchange["KAR"][token1] = token1After["KAR"]
                                tokensWeHaveByExchange["MGX"][token2] = token2After["MGX"]
                                tokensWeHaveByExchange["KAR"][token2] = token2After["KAR"]
                                tokensWeHaveByExchange["MGX"][token3] = token3After["MGX"]
                                tokensWeHaveByExchange["KAR"][token3] = token3After["KAR"]
                                tokensWeHaveByExchange["MGX"][token4] = token4After["MGX"]
                                tokensWeHaveByExchange["KAR"][token4] = token4After["KAR"]
                                let profit = token1AfterTotal.minus(token1Before)
                                let profitUSD = convertToUsd(token1, profit, tokenPairsIn, exchange1, ksmPrice).decimalPlaces(4)
                                let t1diff = token1AfterTotal.minus(token1Before)
                                let t2diff = token2AfterTotal.minus(token2Before)
                                let t3diff = token3AfterTotal.minus(token3Before)
                                let t4diff = token4AfterTotal.minus(token4Before)

                                console.log("token1 ", token1Before, token1AfterTotal, t1diff)
                                console.log("token2 ", token2Before, token2AfterTotal, t2diff)
                                console.log("token3 ", token3Before, token3AfterTotal, t3diff)
                                console.log("token4 ", token4Before, token4AfterTotal, t4diff)
                                console.log("profit in token", profit, token1)
                                console.log("profitUSD", profitUSD)

                                let txOk = false
                                if (swap[0] == true && swap[1] == true && swap[2] == true) {
                                  txOk = true
                                }

                                let slackString = "ARBOT PROFIT " + toPlainString(profitUSD) + " USD    " + " token " + token1 + " " + profit + "\n" +
                                  "txMGX" + swap[0] + "\n" +
                                  "txKAR" + swap[1] + "\n" +
                                  "txMGX 1" + swap[2] + "\n" +
                                  token1 + " | " + token2 + " | " + token3 + " | " + token4 + " | " + token5 + "    " + exchange1 + " " + exchange2 + " " + exchange3 + " " + exchange4
                                slack(slackString)
                                inTrade = false
                                break mainLoop
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  return oppFound
}

const amountCheck2jumpx = async (token1, token2, exchange1, exchange2, tokenPairs, tokensWeHaveByExchange, fee, x) => {
  let tokensWeHaveByExchange10x = { ...tokensWeHaveByExchange }
  tokensWeHaveByExchange10x[exchange1][token1] = new bn(tokensWeHaveByExchange[exchange1][token1]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange1][token2] = new bn(tokensWeHaveByExchange[exchange1][token2]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange2][token1] = new bn(tokensWeHaveByExchange[exchange2][token1]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange2][token2] = new bn(tokensWeHaveByExchange[exchange2][token2]).multipliedBy(new bn(x))
  let result = amountCheck2jump(token1, token2, exchange1, exchange2, tokenPairs, tokensWeHaveByExchange10x, fee)
  result.lostOpportunity = true
  return result
}
const amountCheck3jumpx = async (token1, token2, token3, exchange1, exchange2, exchange3, tokenPairs, tokensWeHaveByExchange, fee, x) => {
  let tokensWeHaveByExchange10x = { ...tokensWeHaveByExchange }
  tokensWeHaveByExchange10x[exchange1][token1] = new bn(tokensWeHaveByExchange[exchange1][token1]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange1][token2] = new bn(tokensWeHaveByExchange[exchange1][token2]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange1][token3] = new bn(tokensWeHaveByExchange[exchange1][token3]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange2][token1] = new bn(tokensWeHaveByExchange[exchange2][token1]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange2][token2] = new bn(tokensWeHaveByExchange[exchange2][token2]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange2][token3] = new bn(tokensWeHaveByExchange[exchange2][token3]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange3][token1] = new bn(tokensWeHaveByExchange[exchange3][token1]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange3][token2] = new bn(tokensWeHaveByExchange[exchange3][token2]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange3][token3] = new bn(tokensWeHaveByExchange[exchange3][token3]).multipliedBy(new bn(x))
  let result = amountCheck3jump(token1, token2, token3, exchange1, exchange2, exchange3, tokenPairs, tokensWeHaveByExchange10x, fee)
  result.lostOpportunity = true
  return result
}
const amountCheck4jumpx = async (token1, token2, token3, token4, exchange1, exchange2, exchange3, exchange4, tokenPairs, tokensWeHaveByExchange, fee, x) => {
  let tokensWeHaveByExchange10x = { ...tokensWeHaveByExchange }
  tokensWeHaveByExchange10x[exchange1][token1] = new bn(tokensWeHaveByExchange[exchange1][token1]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange1][token2] = new bn(tokensWeHaveByExchange[exchange1][token2]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange1][token3] = new bn(tokensWeHaveByExchange[exchange1][token3]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange1][token4] = new bn(tokensWeHaveByExchange[exchange1][token4]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange2][token1] = new bn(tokensWeHaveByExchange[exchange2][token1]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange2][token2] = new bn(tokensWeHaveByExchange[exchange2][token2]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange2][token3] = new bn(tokensWeHaveByExchange[exchange2][token3]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange2][token4] = new bn(tokensWeHaveByExchange[exchange2][token4]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange3][token1] = new bn(tokensWeHaveByExchange[exchange3][token1]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange3][token2] = new bn(tokensWeHaveByExchange[exchange3][token2]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange3][token3] = new bn(tokensWeHaveByExchange[exchange3][token3]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange3][token4] = new bn(tokensWeHaveByExchange[exchange3][token4]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange4][token1] = new bn(tokensWeHaveByExchange[exchange4][token1]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange4][token2] = new bn(tokensWeHaveByExchange[exchange4][token2]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange4][token3] = new bn(tokensWeHaveByExchange[exchange4][token3]).multipliedBy(new bn(x))
  tokensWeHaveByExchange10x[exchange4][token4] = new bn(tokensWeHaveByExchange[exchange4][token4]).multipliedBy(new bn(x))
  let result = amountCheck4jump(token1, token2, token3, token4, exchange1, exchange2, exchange3, exchange4, tokenPairs, tokensWeHaveByExchange10x, fee)
  result.lostOpportunity = true
  return result
}

const amountCheck2jump = async (token1, token2, exchange1, exchange2, tokenPairs, tokensWeHaveByExchange, fee) => {
  let reserveIn1 = new bn(tokenPairs[exchange1][token1][token2][0])
  let reserveOut1 = new bn(tokenPairs[exchange1][token1][token2][1])
  let reserveIn2 = new bn(tokenPairs[exchange2][token2][token1][0])
  let reserveOut2 = new bn(tokenPairs[exchange2][token2][token1][1])

  let reserves = [reserveIn1, reserveOut1, reserveIn2, reserveOut2]

  let amIn1 = new bn(tokensWeHaveByExchange[exchange1][token1])
  let amOut1 = amountOut(amIn1, reserveIn1, reserveOut1, new bn(0))
  let amIn2 = amOut1
  let amOut2 = amountOut(amIn2, reserveIn2, reserveOut2, new bn(0))
  let amIn3 = amOut2

  if (exchange2 != exchange1) {
    amIn2 = new bn(tokensWeHaveByExchange[exchange2][token2]).isGreaterThan(amIn2) ? amIn2 : new bn(tokensWeHaveByExchange[exchange2][token2])
    amOut2 = amountOut(amIn2, reserveIn2, reserveOut2, new bn(0))
    amIn1 = amountIn(amIn2, reserveIn1, reserveOut1, new bn(0))
    amIn3 = amOut2
  }

  let lostOpportunity = false
  if (amIn1 == undefined || amIn1 == 0) {
    amIn1 = new bn("10000000000000000000000000")
    lostOpportunity = true
  }

  let amIn = amIn1.div(new bn(2)).integerValue(bn.ROUND_DOWN)
  let half = amIn
  let profitPlus = 0
  let profitMinus = 0
  let resultPlus = {}
  let resultMinus = {}

  const profit = (amIn, reserveIn1, reserveOut1, reserveIn2, reserveOut2) => {

    let amOut1 = amountOut(new bn(amIn), new bn(reserveIn1), new bn(reserveOut1), new bn(0))
    let amOut2 = amountOut(new bn(amOut1), new bn(reserveIn2), new bn(reserveOut2), new bn(0))

    let profit = amOut2.minus(amIn)
    let amounts = [amIn, amOut1, amIn]
    return {
      amounts,
      profit,
    }
  }

  for (let i = 0; i < 50; i++) {
    half = half.div(new bn(2))
    resultPlus = profit(amIn.plus(half).integerValue(bn.ROUND_DOWN), reserveIn1, reserveOut1, reserveIn2, reserveOut2)
    resultMinus = profit(amIn.minus(half).integerValue(bn.ROUND_DOWN), reserveIn1, reserveOut1, reserveIn2, reserveOut2)
    profitPlus = resultPlus.profit
    profitMinus = resultMinus.profit

    if (profitPlus.isGreaterThan(profitMinus)) {
      amIn = amIn.plus(half).integerValue(bn.ROUND_DOWN)
    } else {
      amIn = amIn.minus(half).integerValue(bn.ROUND_DOWN)
    }
  }

  let maxResult = profitPlus.isGreaterThan(profitMinus) ? resultPlus : resultMinus

  if (maxResult.profit.isGreaterThan(new bn(10000000000))) {
    let amIn1 = maxResult.amounts[0].integerValue(bn.ROUND_DOWN)
    let amOut1 = amountOut(new bn(amIn1), new bn(reserveIn1), new bn(reserveOut1), new bn(0))
    let amOut2 = amountOut(new bn(amOut1), new bn(reserveIn2), new bn(reserveOut2), new bn(0))

    let profit = amOut2.minus(amIn1)
    let logString = new Date().toISOString() + "," +
      amIn1 + "," +
      reserveIn1 + "," +
      reserveOut1 + "," +
      amOut1 + "," +
      reserveIn2 + "," +
      reserveOut2 + "," +
      amOut2 + "," +
      profit + "," +
      lostOpportunity

    if (!stringBuffer[logString]) {
      stringBuffer[logString] = "a"
      log(logString)
    }
  }

  return {
    reserves: reserves,
    amounts: maxResult.amounts,
    profit: maxResult.profit,
    lostOpportunity: lostOpportunity
  }
}

const amountCheck3jump = async (token1, token2, token3, exchange1, exchange2, exchange3, tokenPairs, tokensWeHaveByExchange, fee) => {
  let reserveIn1 = new bn(tokenPairs[exchange1][token1][token2][0])
  let reserveOut1 = new bn(tokenPairs[exchange1][token1][token2][1])
  let reserveIn2 = new bn(tokenPairs[exchange2][token2][token3][0])
  let reserveOut2 = new bn(tokenPairs[exchange2][token2][token3][1])
  let reserveIn3 = new bn(tokenPairs[exchange3][token3][token1][0])
  let reserveOut3 = new bn(tokenPairs[exchange3][token3][token1][1])
  let reserves = [reserveIn1, reserveOut1, reserveIn2, reserveOut2, reserveIn3, reserveOut3]

  let amIn1 = new bn(tokensWeHaveByExchange[exchange1][token1])
  let amOut1 = amountOut(amIn1, reserveIn1, reserveOut1, new bn(0))
  let amIn2 = amOut1
  let amOut2 = amountOut(amIn2, reserveIn2, reserveOut2, new bn(0))
  let amIn3 = amOut2

  if (exchange2 != exchange1) {
    amIn2 = new bn(tokensWeHaveByExchange[exchange2][token2]).isGreaterThan(amIn2) ? amIn2 : new bn(tokensWeHaveByExchange[exchange2][token2])
    amOut2 = amountOut(amIn2, reserveIn2, reserveOut2, new bn(0))
    amIn1 = amountIn(amIn2, reserveIn1, reserveOut1, new bn(0))
    amIn3 = amOut2

  }
  if (exchange3 != exchange2) {
    amIn3 = new bn(tokensWeHaveByExchange[exchange3][token3]).isGreaterThan(amIn3) ? amIn3 : new bn(tokensWeHaveByExchange[exchange3][token3])
    amIn2 = amountIn(amIn3, reserveIn2, reserveOut2, new bn(0))
    amOut2 = amIn3
    amIn1 = amountIn(amIn2, reserveIn1, reserveOut1, new bn(0))
    amOut1 = amIn2

  }

  let lostOpportunity = false
  if (amIn1 == undefined || amIn1 == 0) {
    amIn1 = new bn("10000000000000000000000000")
    lostOpportunity = true
  }

  let amIn = amIn1.div(new bn(2)).integerValue(bn.ROUND_DOWN)
  let half = amIn
  let profitPlus = 0
  let profitMinus = 0
  let resultPlus = {}
  let resultMinus = {}

  const profit = (amIn, reserveIn1, reserveOut1, reserveIn2, reserveOut2, reserveIn3, reserveOut3) => {

    let amOut1 = amountOut(new bn(amIn), new bn(reserveIn1), new bn(reserveOut1), new bn(0))
    let amOut2 = amountOut(new bn(amOut1), new bn(reserveIn2), new bn(reserveOut2), new bn(0))
    let amOut3 = amountOut(new bn(amOut2), new bn(reserveIn3), new bn(reserveOut3), new bn(0))
    let profit = amOut3.minus(amIn)
    let amounts = [amIn, amOut1, amOut2, amOut3.multipliedBy(new bn(0.995)).integerValue(bn.ROUND_DOWN)]
    return {
      amounts,
      profit,
    }
  }

  for (let i = 0; i < 50; i++) {
    half = half.div(new bn(2))
    resultPlus = profit(amIn.plus(half).integerValue(bn.ROUND_DOWN), reserveIn1, reserveOut1, reserveIn2, reserveOut2, reserveIn3, reserveOut3)
    resultMinus = profit(amIn.minus(half).integerValue(bn.ROUND_DOWN), reserveIn1, reserveOut1, reserveIn2, reserveOut2, reserveIn3, reserveOut3)
    profitPlus = resultPlus.profit
    profitMinus = resultMinus.profit

    if (profitPlus.isGreaterThan(profitMinus)) {
      amIn = amIn.plus(half).integerValue(bn.ROUND_DOWN)
    } else {
      amIn = amIn.minus(half).integerValue(bn.ROUND_DOWN)
    }
  }

  let maxResult = profitPlus.isGreaterThan(profitMinus) ? resultPlus : resultMinus

  if (maxResult.profit.isGreaterThan(new bn(10000000000))) {
    let amIn1 = maxResult.amounts[0].integerValue(bn.ROUND_DOWN)
    let amOut1 = amountOut(new bn(amIn1), new bn(reserveIn1), new bn(reserveOut1), new bn(0))
    let amOut2 = amountOut(new bn(amOut1), new bn(reserveIn2), new bn(reserveOut2), new bn(0))
    let amOut3 = amountOut(new bn(amOut2), new bn(reserveIn3), new bn(reserveOut3), new bn(0))

    let profit = amOut3.minus(amIn1)
    let logString = new Date().toISOString() + "," +
      amIn1 + "," +
      reserveIn1 + "," +
      reserveOut1 + "," +
      amOut1 + "," +
      reserveIn2 + "," +
      reserveOut2 + "," +
      amOut2 + "," +
      reserveIn3 + "," +
      reserveOut3 + "," +
      amOut3 + "," +
      profit + "," +
      lostOpportunity

    if (!stringBuffer[logString]) {
      stringBuffer[logString] = "a"
      log(logString)
    }

  }

  return {
    reserves: reserves,
    amounts: maxResult.amounts,
    profit: maxResult.profit,
    lostOpportunity: lostOpportunity
  }
}

const amountCheck4jump = async (token1, token2, token3, token4, exchange1, exchange2, exchange3, exchange4, tokenPairs, tokensWeHaveByExchange, fee) => {

  let reserveIn1 = new bn(tokenPairs[exchange1][token1][token2][0])
  let reserveOut1 = new bn(tokenPairs[exchange1][token1][token2][1])
  let reserveIn2 = new bn(tokenPairs[exchange2][token2][token3][0])
  let reserveOut2 = new bn(tokenPairs[exchange2][token2][token3][1])
  let reserveIn3 = new bn(tokenPairs[exchange3][token3][token4][0])
  let reserveOut3 = new bn(tokenPairs[exchange3][token3][token4][1])
  let reserveIn4 = new bn(tokenPairs[exchange4][token4][token1][0])
  let reserveOut4 = new bn(tokenPairs[exchange4][token4][token1][1])
  let reserves = [reserveIn1, reserveOut1, reserveIn2, reserveOut2, reserveIn3, reserveOut3, reserveIn4, reserveOut4]
  let amIn1 = new bn(tokensWeHaveByExchange[exchange1][token1])
  let amOut1 = amountOut(amIn1, reserveIn1, reserveOut1, new bn(0))
  let amIn2 = amOut1
  let amOut2 = amountOut(amIn2, reserveIn2, reserveOut2, new bn(0))
  let amIn3 = amOut2
  let amOut3 = amountOut(amIn3, reserveIn3, reserveOut3, new bn(0))
  let amIn4 = amOut3
  if (exchange2 != exchange1) {
    amIn2 = new bn(tokensWeHaveByExchange[exchange2][token2]).isGreaterThan(amIn2) ? amIn2 : new bn(tokensWeHaveByExchange[exchange2][token2])
    amOut2 = amountOut(amIn2, reserveIn2, reserveOut2, new bn(0))
    amIn1 = amountIn(amIn2, reserveIn1, reserveOut1, new bn(0))
    amIn3 = amOut2
    amOut3 = amountOut(amIn3, reserveIn3, reserveOut3, new bn(0))
    amIn4 = amOut3
  }
  if (exchange3 != exchange2) {
    amIn3 = new bn(tokensWeHaveByExchange[exchange3][token3]).isGreaterThan(amIn3) ? amIn3 : new bn(tokensWeHaveByExchange[exchange3][token3])
    amOut3 = amountOut(amIn3, reserveIn3, reserveOut3, new bn(0))
    amIn2 = amountIn(amIn3, reserveIn2, reserveOut2, new bn(0))
    amOut2 = amIn3
    amIn1 = amountIn(amIn2, reserveIn1, reserveOut1, new bn(0))
    amOut1 = amIn2
    amIn4 = amOut3
  }
  if (exchange4 != exchange3) {
    amIn4 = new bn(tokensWeHaveByExchange[exchange4][token4]).isGreaterThan(amIn4) ? amIn4 : new bn(tokensWeHaveByExchange[exchange4][token4])
    amIn3 = amountIn(amIn4, reserveIn3, reserveOut3, new bn(0))
    amOut3 = amIn3
    amIn2 = amountIn(amIn3, reserveIn2, reserveOut2, new bn(0))
    amOut2 = amIn3
    amIn1 = amountIn(amIn2, reserveIn1, reserveOut1, new bn(0))
    amOut1 = amIn2
  }

  var lostOpportunity = false

  if (isNaN(amIn1)) {
    amIn1 = new bn("100000000000000000000")
    lostOpportunity = true
  }

  let amIn = amIn1.div(new bn(2))
  let half = amIn
  let profitPlus = 0
  let profitMinus = 0
  let resultPlus = {}
  let resultMinus = {}

  const profit = (amIn, reserveIn1, reserveOut1, reserveIn2, reserveOut2, reserveIn3, reserveOut3, reserveIn4, reserveOut4) => {

    let amOut1 = amountOut(new bn(amIn), new bn(reserveIn1), new bn(reserveOut1), new bn(0))
    let amOut2 = amountOut(new bn(amOut1), new bn(reserveIn2), new bn(reserveOut2), new bn(0))
    let amOut3 = amountOut(new bn(amOut2), new bn(reserveIn3), new bn(reserveOut3), new bn(0))
    let amOut4 = amountOut(new bn(amOut3), new bn(reserveIn4), new bn(reserveOut4), new bn(0))
    let profit = amOut4.minus(amIn)
    let amounts = [amIn, amOut1, amOut2, amOut3, amOut4.multipliedBy(new bn(0.995)).integerValue(bn.ROUND_DOWN)]
    return {
      amounts,
      profit
    }
  }

  for (let i = 0; i < 50; i++) {
    half = half.div(new bn(2))
    resultPlus = profit(amIn.plus(half).integerValue(bn.ROUND_DOWN), reserveIn1, reserveOut1, reserveIn2, reserveOut2, reserveIn3, reserveOut3, reserveIn4, reserveOut4)
    resultMinus = profit(amIn.minus(half).integerValue(bn.ROUND_DOWN), reserveIn1, reserveOut1, reserveIn2, reserveOut2, reserveIn3, reserveOut3, reserveIn4, reserveOut4)
    profitPlus = resultPlus.profit
    profitMinus = resultMinus.profit

    if (profitPlus.isGreaterThan(profitMinus)) {
      amIn = amIn.plus(half).integerValue(bn.ROUND_DOWN)
    } else {
      amIn = amIn.minus(half).integerValue(bn.ROUND_DOWN)
    }
  }

  let maxResult = profitPlus.isGreaterThan(profitMinus) ? resultPlus : resultMinus

  if (maxResult.profit.isGreaterThan(new bn(10000000000))) {
    let amIn1 = maxResult.amounts[0]
    let amOut1 = amountOut(new bn(amIn1), new bn(reserveIn1), new bn(reserveOut1), new bn(0))
    let amOut2 = amountOut(new bn(amOut1), new bn(reserveIn2), new bn(reserveOut2), new bn(0))
    let amOut3 = amountOut(new bn(amOut2), new bn(reserveIn3), new bn(reserveOut3), new bn(0))
    let amOut4 = amountOut(new bn(amOut3), new bn(reserveIn4), new bn(reserveOut4), new bn(0))

    let profit = amOut3.minus(amIn1)
    let logString = new Date().toISOString() + "," +
      amIn1 + "," +
      reserveIn1 + "," +
      reserveOut1 + "," +
      amOut1 + "," +
      reserveIn2 + "," +
      reserveOut2 + "," +
      amOut2 + "," +
      reserveIn3 + "," +
      reserveOut3 + "," +
      amOut3 + "," +
      reserveIn4 + "," +
      reserveOut4 + "," +
      amOut4 + "," +
      profit + "," +
      lostOpportunity

    if (!stringBuffer[logString]) {
      stringBuffer[logString] = "a"
      log(logString)
    }
  }

  return {
    reserves: reserves,
    profit: maxResult.profit,
    amounts: maxResult.amounts,
    lostOpportunity: lostOpportunity
  }
}

const computeFees = (exchanges, tokenPairs, ksmPrice) => {

  let mgxFee = new bn("14000000000000000000")
  let karFee = new bn("2200000000")
  let mgxFeeUsd = convertToUsd("0", mgxFee, tokenPairs, "MGX", ksmPrice)
  let karFeeUsd = convertToUsd("Token KAR", karFee, tokenPairs, "KAR", ksmPrice)

  let fees = new bn(0)
  for (let n = 0; n < exchanges.length; n++) {
    if (exchanges[n] == "MGX") {
      fees = fees.plus(mgxFeeUsd)
    }
    if (exchanges[n] == "KAR") {
      fees = fees.plus(karFeeUsd)
    }

  }

  return fees
}

const loadExchange_MGX = async (tokenPairs, tokensWeHaveByExchange) => {
  var instance = Mangata.getInstance([runtimeConfig.mgxWsEndpoint]);
  var api = instance.getApi()
  var pools = instance.getPools()

  var tokens = instance.getOwnedTokens(mgxAddress)

  let results = await Promise.all([instance, api, pools, tokens])
  instance = results[0]
  api = results[1]
  pools = results[2]
  tokens = results[3]
  tokenPairs = {}
  tokensWeHaveByExchange = {}
  console.log("pools", pools)
  console.log("pools", pools)
  console.log("pools", pools)
  for (let n = 0; n < pools.length; n++) {
    tokenPairs[pools[n].firstTokenId] = {}
  }
  for (let n = 0; n < pools.length; n++) {
    if (!tokenPairs[pools[n].secondTokenId]) tokenPairs[pools[n].secondTokenId] = {}
  }
  for (let n = 0; n < pools.length; n++) {
    tokenPairs[pools[n].firstTokenId][pools[n].secondTokenId] = [toPlainString(pools[n].firstTokenAmount), toPlainString(pools[n].secondTokenAmount)]
    tokenPairs[pools[n].secondTokenId][pools[n].firstTokenId] = [toPlainString(pools[n].secondTokenAmount), toPlainString(pools[n].firstTokenAmount)]
  }
  for (const token in tokens) {
    tokensWeHaveByExchange[token] = toPlainString(tokens[token].balance.free)
  }
  tokensWeHaveByExchange["0"] = toPlainString(new bn(tokensWeHaveByExchange["0"]).minus(new bn("50000000000000000000")))

  return {
    tokenPairs,
    tokensWeHaveByExchange,
    api,
    instance
  }
}

const loadExchange_KAR = async (tokenPairs, tokensWeHaveByExchange) => {
  let provider = new WsProvider(runtimeConfig.karDexEndpoint);
  var api = await ApiPromise.create(
    options({ provider: provider })
  );
  var pools = api.query.dex.liquidityPool.entries()
  var tokens = api.query.tokens.accounts.entries(karAddress)
  var karTokenAmount = api.query.system.account(karAddress)
  let results = await Promise.all([pools, tokens, karTokenAmount])
  pools = results[0]
  tokens = results[1]
  tokenPairs = {}
  tokensWeHaveByExchange = {}
  karTokenAmount = toPlainString(results[2].data.free)

  for (let n = 0; n < pools.length; n++) {
    let tokenName0 = Object.keys(pools[n][0].toHuman()[0][0])[0].toString() + " " + Object.values(pools[n][0].toHuman()[0][0])[0].toString()
    if (translationTable[tokenName0]) {
      tokenName0 = translationTable[tokenName0]
    }
    tokenPairs[tokenName0] = {}
  }
  for (let n = 0; n < pools.length; n++) {
    let tokenName1 = Object.keys(pools[n][0].toHuman()[0][1])[0].toString() + " " + Object.values(pools[n][0].toHuman()[0][1])[0].toString()
    if (translationTable[tokenName1]) {
      tokenName1 = translationTable[tokenName1]
    }
    if (!tokenPairs[tokenName1]) tokenPairs[tokenName1] = {}
  }
  for (let n = 0; n < pools.length; n++) {
    let tokenName0 = Object.keys(pools[n][0].toHuman()[0][0])[0].toString() + " " + Object.values(pools[n][0].toHuman()[0][0])[0].toString()
    let tokenName1 = Object.keys(pools[n][0].toHuman()[0][1])[0].toString() + " " + Object.values(pools[n][0].toHuman()[0][1])[0].toString()
    if (translationTable[tokenName0]) {
      tokenName0 = translationTable[tokenName0]
    }
    if (translationTable[tokenName1]) {
      tokenName1 = translationTable[tokenName1]
    }
    let reserve0 = toPlainString(pools[n][1][0])
    let reserve1 = toPlainString(pools[n][1][1])

    tokenPairs[tokenName0][tokenName1] = [reserve0, reserve1]
    tokenPairs[tokenName1][tokenName0] = [reserve1, reserve0]
  }

  for (let n = 0; n < tokens.length; n++) {
    let tokenName0 = Object.keys(tokens[n][0].toHuman()[1])[0] + " " + Object.values(tokens[n][0].toHuman()[1])[0]
    if (translationTable[tokenName0]) {
      tokenName0 = translationTable[tokenName0]
    }
    tokensWeHaveByExchange[tokenName0] = toPlainString(tokens[n][1].free)
  }

  tokensWeHaveByExchange["Token KAR"] = toPlainString(new bn(karTokenAmount).minus(new bn("5000000000000")))

  return {
    tokenPairs,
    tokensWeHaveByExchange,
    api
  }
}

const timeoutPromise = (interval) => {
  return new Promise((resolve, reject) => {
    setTimeout(function () {
      resolve("done");
    }, interval);
  });
};

const simSwapReserveChange = async (exchangeDatas, exchange, tokenPairss, tx) => {

  let originalTokenPairs = JSON.parse(JSON.stringify(tokenPairss));
  let tokenPairs2 = JSON.parse(JSON.stringify(tokenPairss));
  console.log("----------------simSwapReserveChange----------------------")
  let ignoreBlock = false
  let tradeOk = true

  if (exchange == "MGX") {

    let api = exchangeDatas["MGX"]["api"]
    let method = tx.method._meta.name.toString()
    let args = tx.method.args
    let reserveIn = tokenPairs2[exchange][args[0].toString()][args[1].toString()][0]
    let reserveOut = tokenPairs2[exchange][args[0].toString()][args[1].toString()][1]
    let sold_asset_amount = new bn(0)
    let sold_asset_id = args[0]
    let reserve1new = new bn(0)
    let reserve2new = new bn(0)
    let amOut = new bn(0)

    console.log(tx.signer.toString(), args[1].toString())
    let usersAmount = await api.query.tokens.accounts(tx.signer.toString(), args[0])
    usersAmount = new bn(usersAmount.free)

    if (new bn(sold_asset_id).isEqualTo(new bn(0))) {
      usersAmount = new bn(usersAmount).minus(new bn("10000000000000000000"))
    }

    if (method == "sell_asset") {
      sold_asset_amount = new bn(args[2])

      amOut = amountOut(new bn(args[2]), new bn(reserveIn), new bn(reserveOut), new bn(0))
      let bnb_treasury_amount = sold_asset_amount.multipliedBy(new bn(5)).div(new bn(10000)).integerValue(bn.ROUND_DOWN).plus(new bn(1)).multipliedBy(new bn(2))

      reserve1new = new bn(reserveIn).plus(sold_asset_amount).minus(bnb_treasury_amount)
      reserve2new = new bn(reserveOut).minus(amOut)

      if (new bn(usersAmount).isLessThan(sold_asset_amount)) {
        tradeOk = false
      }
    }
    if (method == "buy_asset") {
      amOut = new bn(args[2])
      sold_asset_amount = amountIn(amOut, new bn(reserveIn), new bn(reserveOut), new bn(0))
      let bnb_treasury_amount = sold_asset_amount.multipliedBy(new bn(5)).div(new bn(10000)).integerValue(bn.ROUND_DOWN).plus(new bn(1)).multipliedBy(new bn(2))

      reserve1new = reserveIn.plus(sold_asset_amount).minus(bnb_treasury_amount)
      reserve2new = reserveOut.minus(args[2])

      if (new bn(usersAmount).isLessThan(sold_asset_amount)) {
        tradeOk = false
      }
    }

    if (new bn(sold_asset_id).isEqualTo(new bn(0)) || !tokenPairs2[exchange][sold_asset_id.toString()]["0"]) {
    }
    else {
      let bnb_treasury_amount = sold_asset_amount.multipliedBy(new bn(5)).div(new bn(10000)).integerValue(bn.ROUND_DOWN).plus(new bn(1)).multipliedBy(new bn(2))

      reserveIn = new bn(tokenPairs2[exchange][sold_asset_id.toString()]["0"][0])
      reserveOut = new bn(tokenPairs2[exchange][sold_asset_id.toString()]["0"][1])

      let settleAmountInMangata = amountOutNoFee(bnb_treasury_amount, new bn(reserveIn), new bn(reserveOut), new bn(0))

      let bnbReserve1new = reserveIn.plus(bnb_treasury_amount)
      let bnbReserve2new = reserveOut.minus(settleAmountInMangata)

      tokenPairs2[exchange][sold_asset_id.toString()]["0"][0] = bnbReserve1new
      tokenPairs2[exchange][sold_asset_id.toString()]["0"][1] = bnbReserve2new
      tokenPairs2[exchange]["0"][sold_asset_id.toString()][0] = bnbReserve2new
      tokenPairs2[exchange]["0"][sold_asset_id.toString()][1] = bnbReserve1new

      console.log("bnb of ", toPlainString(bnb_treasury_amount), sold_asset_id,)
      console.log(reserveIn, reserveOut, bnbReserve1new, bnbReserve2new, toPlainString(bnb_treasury_amount), toPlainString(settleAmountInMangata))
    }

    tokenPairs2[exchange][args[0]][args[1]][0] = reserve1new
    tokenPairs2[exchange][args[0]][args[1]][1] = reserve2new
    tokenPairs2[exchange][args[1]][args[0]][0] = reserve2new
    tokenPairs2[exchange][args[1]][args[0]][1] = reserve1new

  }

  if (exchange == "KAR") {

    let path = 0
    let section = tx.method.section
    if (section == "aggregatedDex") {
      path = tx.method.args[0].toHuman()

      if (path.length < 2) {
        let subsection0 = path[0]
        let subsection0Name = Object.keys(subsection0)[0].toString()
        if (subsection0Name != "Taiga") {
          path = Object.values(subsection0)[0]
        }
        else {
          tradeOk = false
          ignoreBlock = true
          path = 0
        }
      }
      else {
        let subsection0 = path[0]
        let subsection0Name = Object.keys(subsection0)[0].toString()

        let subsection1 = path[1]
        let subsection1Name = Object.keys(subsection1)[0].toString()

        if (subsection0Name != "Taiga" && subsection1Name != "Taiga") {
          let path0 = Object.values(subsection0)[0]
          let path1 = Object.values(subsection1)[0]

          path0.splice(path0.length - 1, 1)

          path = path0.concat(path1)
        }
        else {
          tradeOk = false
          ignoreBlock = true
          path = 0
        }
      }
    }

    if (section == "dex") {
      path = tx.method.args[0].toHuman()
    }

    if (path != 0) {
      let wrongPath = false
      let a = JSON.stringify(path, null, 4)
      console.log(a)

      let tokenNames = []
      let reserveIns = []
      let reserveOuts = []

      for (let n = 0; n < path.length; n++) {
        tokenNames[n] = Object.keys(path[n])[0].toString() + " " + Object.values(path[n])[0].toString()
        if (translationTable[tokenNames[n]]) {
          tokenNames[n] = translationTable[tokenNames[n]]
        }
      }

      let b = JSON.stringify(tokenNames, null, 4)
      for (let n = 0; n < tokenNames.length - 1; n++) {

        tokenPairs2[exchange][tokenNames[n]][tokenNames[n + 1]][0] ? reserveIns[n] = tokenPairs2[exchange][tokenNames[n]][tokenNames[n + 1]][0] : wrongPath = true
        tokenPairs2[exchange][tokenNames[n]][tokenNames[n + 1]][1] ? reserveOuts[n] = tokenPairs2[exchange][tokenNames[n]][tokenNames[n + 1]][1] : wrongPath = true
      }

      if (!wrongPath) {
        let api = exchangeDatas["KAR"]["api"]

        let tokenNameArray = tokenNames[0].toString().split(" ")
        let tokenType = tokenNameArray[0]
        let tokenName = tokenNameArray[1]

        let sold_asset_id = {}
        sold_asset_id[tokenType] = tokenName

        let usersAmount = new bn(0)

        if (tokenName == "KAR") {
          usersAmount = await api.query.system.account(tx.signer.toString())
          usersAmount = new bn(usersAmount.data.free).minus(new bn("1000000000000"))
        }

        else {
          usersAmount = await api.query.tokens.accounts(tx.signer.toString(), path[0])
          usersAmount = usersAmount.free
        }

        let amOut = new bn(0)
        let amIn = new bn(0)

        let amInForCheck = new bn(0)
        let amOutForCheck = new bn(0)
        if (tx.method.method == "swapWithExactSupply") {

          amIn = new bn(tx.method.args[1])
          let minAmOut = new bn(tx.method.args[2])
          amInForCheck = amIn
          for (let n = 0; n < tokenNames.length - 1; n++) {

            let reserve1 = tokenPairs2[exchange][tokenNames[n]][tokenNames[n + 1]][0]
            let reserve2 = tokenPairs2[exchange][tokenNames[n]][tokenNames[n + 1]][1]

            let amOut = amountOut(amIn, new bn(reserve1), new bn(reserve2), new bn(0))

            let reserve1new = new bn(reserve1).plus(amIn)
            let reserve2new = new bn(reserve2).minus(amOut)
            tokenPairs2[exchange][tokenNames[n]][tokenNames[n + 1]][0] = reserve1new
            tokenPairs2[exchange][tokenNames[n]][tokenNames[n + 1]][1] = reserve2new
            tokenPairs2[exchange][tokenNames[n + 1]][tokenNames[n]][1] = reserve1new
            tokenPairs2[exchange][tokenNames[n + 1]][tokenNames[n]][0] = reserve2new
            amIn = amOut
            amOutForCheck = amOut
          }
          if (minAmOut.isGreaterThan(amOutForCheck)) {
            tradeOk = false
          }
        }

        if (tx.method.method == "swapWithExactTarget") {
          amOut = new bn(tx.method.args[1])
          amOutForCheck = amOut
          let maxAmIn = new bn(tx.method.args[2])
          for (let n = tokenNames.length - 1; n > 0; n--) {

            let reserve1 = tokenPairs2[exchange][tokenNames[n - 1]][tokenNames[n]][0]
            let reserve2 = tokenPairs2[exchange][tokenNames[n - 1]][tokenNames[n]][1]
            let amIn = amountIn(amOut, new bn(reserve1), new bn(reserve2), new bn(0))
            let reserve1new = new bn(reserve1).plus(amIn)
            let reserve2new = new bn(reserve2).minus(amOut)
            tokenPairs2[exchange][tokenNames[n - 1]][tokenNames[n]][0] = reserve1new
            tokenPairs2[exchange][tokenNames[n - 1]][tokenNames[n]][1] = reserve2new
            tokenPairs2[exchange][tokenNames[n]][tokenNames[n - 1]][1] = reserve1new
            tokenPairs2[exchange][tokenNames[n]][tokenNames[n - 1]][0] = reserve2new
            amOut = amIn
            amInForCheck = amIn
          }
          if (amInForCheck.isGreaterThan(maxAmIn)) {
            tradeOk = false
          }
        }

        if (tokenNameArray[1] == "KAR") {
          usersAmount = new bn(usersAmount).minus(new bn("1000000000000"))
        }
        if (new bn(usersAmount).isLessThan(amInForCheck)) {
          tradeOk = false
        }

      }
    }

  }
  console.log("tradeOk", tradeOk)
  console.log("")
  if (tradeOk) {
    return {
      tokenPairs: tokenPairs2,
      ignoreBlock: ignoreBlock
    }
  }
  else {
    return {
      tokenPairs: originalTokenPairs,
      ignoreBlock: ignoreBlock
    }
  }

}

const updateTokenPairs = (tokenPairss, exchange, t1, t2, soldAmount, boughtAmount) => {
  console.log("----------------updateTokenPairs----------------------")
  console.log("----------------updateTokenPairs----------------------")
  let tokenPairs = tokenPairss
  let reserve1new = new bn(0)
  let reserve2new = new bn(0)
  if (exchange == "MGX") {
    let reserveIn = new bn(tokenPairs[exchange][t1][t2][0])
    let reserveOut = new bn(tokenPairs[exchange][t1][t2][1])
    reserve1new = reserveIn.plus(new bn(soldAmount))
    reserve2new = reserveOut.minus(new bn(boughtAmount))
    var a = JSON.stringify(tokenPairs, null, 4)
    console.log(a)
    console.log(t1, t2, toPlainString(soldAmount), toPlainString(boughtAmount), reserveIn, reserveOut)
  }

  tokenPairs[exchange][t1][t2][0] = reserve1new
  tokenPairs[exchange][t1][t2][1] = reserve2new
  tokenPairs[exchange][t2][t1][0] = reserve2new
  tokenPairs[exchange][t2][t1][1] = reserve1new
  var b = JSON.stringify(tokenPairs, null, 4)
  console.log(b)
  console.log("----------------updateTokenPairs----------------------")
  console.log("----------------updateTokenPairs----------------------")
  return tokenPairs
}

const updateDexPairsOnline = async (exchange, instance, api) => {
  let tokenPairs = {}
  if (exchange == "MGX") {
    const pools = await instance.getPools()
    for (let n = 0; n < pools.length; n++) {
      tokenPairs[pools[n].firstTokenId] = {}
    }
    for (let n = 0; n < pools.length; n++) {
      if (!tokenPairs[pools[n].secondTokenId]) tokenPairs[pools[n].secondTokenId] = {}
    }
    for (let n = 0; n < pools.length; n++) {
      tokenPairs[pools[n].firstTokenId][pools[n].secondTokenId] = [pools[n].firstTokenAmount.toString(), pools[n].secondTokenAmount.toString()]
      tokenPairs[pools[n].secondTokenId][pools[n].firstTokenId] = [pools[n].secondTokenAmount.toString(), pools[n].firstTokenAmount.toString()]
    }
  }

  if (exchange == "KAR") {
    const pools = await api.query.dex.liquidityPool.entries()
    for (let n = 0; n < pools.length; n++) {
      let tokenName0 = Object.keys(pools[n][0].toHuman()[0][0])[0].toString() + " " + Object.values(pools[n][0].toHuman()[0][0])[0].toString()
      if (translationTable[tokenName0]) {
        tokenName0 = translationTable[tokenName0]
      }
      tokenPairs[tokenName0] = {}
    }
    for (let n = 0; n < pools.length; n++) {
      let tokenName1 = Object.keys(pools[n][0].toHuman()[0][1])[0].toString() + " " + Object.values(pools[n][0].toHuman()[0][1])[0].toString()
      if (translationTable[tokenName1]) {
        tokenName1 = translationTable[tokenName1]
      }
      if (!tokenPairs[tokenName1]) tokenPairs[tokenName1] = {}
    }
    for (let n = 0; n < pools.length; n++) {
      let tokenName0 = Object.keys(pools[n][0].toHuman()[0][0])[0].toString() + " " + Object.values(pools[n][0].toHuman()[0][0])[0].toString()
      let tokenName1 = Object.keys(pools[n][0].toHuman()[0][1])[0].toString() + " " + Object.values(pools[n][0].toHuman()[0][1])[0].toString()
      if (translationTable[tokenName0]) {
        tokenName0 = translationTable[tokenName0]
      }
      if (translationTable[tokenName1]) {
        tokenName1 = translationTable[tokenName1]
      }
      let reserve0 = toPlainString(pools[n][1][0])
      let reserve1 = toPlainString(pools[n][1][1])

      tokenPairs[tokenName0][tokenName1] = [reserve0, reserve1]
      tokenPairs[tokenName1][tokenName0] = [reserve1, reserve0]
    }

  }

  return tokenPairs

}

const updateTokenPairsOnline = async (tokenPairss, exchange, t1, t2, instance) => {
  console.log("----------------updateTokenPairsOnline----------------------")
  console.log("----------------updateTokenPairsOnline----------------------")
  let tokenPairs = tokenPairss
  let reserves = await getReserves(t1, t2, instance)
  let reserve1new = reserves.reserve1
  let reserve2new = reserves.reserve2
  console.log(t1, t2, toPlainString(tokenPairs[exchange][t1][t2][0]), toPlainString(tokenPairs[exchange][t1][t2][1]), toPlainString(reserve1new), toPlainString(reserve2new))
  tokenPairs[exchange][t1][t2][0] = reserve1new
  tokenPairs[exchange][t1][t2][1] = reserve2new
  tokenPairs[exchange][t2][t1][0] = reserve2new
  tokenPairs[exchange][t2][t1][1] = reserve1new
  console.log("----------------updateTokenPairsOnline----------------------")
  console.log("----------------updateTokenPairsOnline----------------------")
  return tokenPairs
}

const toPlainString = (num) => {
  return ("" + num).replace(
    /(-?)(\d*)\.?(\d+)e([+-]\d+)/,
    function (a, b, c, d, e) {
      return e < 0
        ? b + "0." + Array(1 - e - c.length).join("0") + c + d
        : b + c + d + Array(e - d.length + 1).join("0");
    }
  );
};

const waitForNewBlock = async (api, blockCount) => {
  let count = 0;
  const numberOfBlocks = blockCount || 2;

  return new Promise(async (resolve) => {
    const unsubscribe = await api.rpc.chain.subscribeNewHeads((lastHeader) => {
      console.log(`******************last block #${lastHeader.number} has hash ${lastHeader.hash}`);
      if (++count === numberOfBlocks) {
        unsubscribe();
        resolve(true);
      }
    });
  });

}

const getReserves = async (token1, token2, instance) => {
  let reserve1 = new bn(0)
  let reserve2 = new bn(0)

  const balance1 = instance.getAmountOfTokenIdInPool(token1, token2)
  const balance2 = instance.getAmountOfTokenIdInPool(token2, token1)
  await Promise.all([balance1, balance2]).then((values) => {
    if (new bn(values[0][0]).isEqualTo(new bn(0))) {

      reserve1 = values[1][1]
      reserve2 = values[1][0]
    }
    else {
      reserve1 = values[0][0]
      reserve2 = values[0][1]
    }
  })

  return { reserve1, reserve2 }
}

const getBlockNumber = async (api) => {
  const block = await api.rpc.chain.getBlock();
  return block.block.header.number.toString();
}

const convertToUsd = (token, amount, tokenPairs, exchange, ksmPrice) => {

  let goal = "4"
  let path = findPath(token, goal, tokenPairs, exchange)
  let amIn = new bn(amount)
  let amOut = new bn(amount)
  let ksmAmount = new bn(0)
  if (!path) {
    console.log("KKCINA", token, exchange)
    ksmAmount = new bn(0)
  }
  else if (path.length > 1) {
    for (let n = 0; n < path.length - 1; n++) {
      amOut = amIn.multipliedBy(new bn(tokenPairs[exchange][path[n]][path[n + 1]][1])).div(new bn(tokenPairs[exchange][path[n]][path[n + 1]][0]))
      amIn = amOut
    }
  }
  ksmAmount = amOut
  let usdValue = ksmAmount.multipliedBy(new bn(ksmPrice)).div(new bn(1000000000000))
  return usdValue
}

function findPath(start, goal, tokenPairs, exchange) {
  let graph = {}
  for (let token in tokenPairs[exchange]) {
    graph[token] = []
    for (let connectingToken in tokenPairs[exchange][token]) {
      graph[token].push(connectingToken)
    }
  }

  let queue = [start];
  let visited = {};
  let cameFrom = {};

  visited[start] = true;
  cameFrom[start] = null;

  while (queue.length > 0) {
    let current = queue.shift();

    if (current === goal) {
      let path = [goal];
      let currentNode = goal;
      while (currentNode !== start) {
        currentNode = cameFrom[currentNode];
        path.unshift(currentNode);
      }
      return path;
    }

    for (let neighbor of graph[current]) {
      if (!visited[neighbor]) {
        visited[neighbor] = true;
        cameFrom[neighbor] = current;
        queue.push(neighbor);
      }
    }
  }

  let path = [goal];
  let currentNode = goal;
  while (currentNode !== start) {
    currentNode = cameFrom[currentNode];
    if (currentNode) {
      path.unshift(currentNode);
    } else {
      return null;
    }
  }
  console.log(path)
  return path;
}

function reconstructPath(cameFrom, currentNode) {
  let path = [currentNode];
  while (currentNode in cameFrom) {
    currentNode = cameFrom[currentNode];
    path.unshift(currentNode);
  }
  return path;
}

const doSwap = async (exchanges, exchangeDatas, tokens, amountIns, accounts, source) => {

  console.log("SWAP+++++++++++++++++++++++++++++")
  console.log("SWAP+++++++++++++++++++++++++++++")
  console.log(new Date().toISOString(), "do swap start")
  for (let n = 0; n < exchanges.length; n++) {
    console.log(exchanges[n], tokens[n], tokens[n + 1], amountIns[n], amountIns[n + 1])
  }

  let mgxSwaps = []
  let karSwaps = []
  for (let n = 0; n < exchanges.length; n++) {
    if (exchanges[n] == "MGX") {

      let token1 = tokens[n]
      let token2 = tokens[n + 1]

      let lastSwap = mgxSwaps.length - 1
      if (mgxSwaps.length > 0) {
      }

      if (mgxSwaps.length > 0 && mgxSwaps[lastSwap][0][mgxSwaps[lastSwap][0].length - 1] == token1) {
        mgxSwaps[lastSwap][0].push(token2)
        mgxSwaps[lastSwap][2] = toPlainString(amountIns[n + 1])
      }
      else {
        mgxSwaps.push([[token1, token2], toPlainString(amountIns[n]), toPlainString(amountIns[n + 1])])
      }

    }
    if (exchanges[n] == "KAR") {

      let token1 = tokens[n]
      if (translationTable[token1]) {
        token1 = translationTable[token1]
      }
      let tokenNameArray = token1.toString().split(" ")
      let tokenType = tokenNameArray[0]
      let tokenName = tokenNameArray[1]
      token1 = {}
      token1[tokenType] = tokenName
      let token2 = tokens[n + 1]
      if (translationTable[token2]) {
        token2 = translationTable[token2]
      }
      tokenNameArray = token2.toString().split(" ")
      tokenType = tokenNameArray[0]
      tokenName = tokenNameArray[1]
      token2 = {}
      token2[tokenType] = tokenName

      let lastSwap = karSwaps.length - 1
      if (karSwaps.length > 0) {
      }

      if (karSwaps.length > 0 && karSwaps[lastSwap][0][karSwaps[lastSwap][0].length - 1] == token1) {
        karSwaps[lastSwap][0].push(token2)
        karSwaps[lastSwap][2] = toPlainString(amountIns[n + 1])
      }
      else {
        karSwaps.push([[token1, token2], toPlainString(amountIns[n]), toPlainString(amountIns[n + 1])])
      }
    }
  }

  let mgxSwapsForBatch = []
  let mgxSwapsForBatchText = []

  for (let n = 0; n < mgxSwaps.length; n++) {
    let path = mgxSwaps[n][0]
    console.log("path", path)

    if (path.length < 2) {
      mgxSwapsForBatchText.push("api.tx.xyk.sellAsset(", path[0], path[1], mgxSwaps[n][1], mgxSwaps[n][2], ")")
    }
    else {
      mgxSwapsForBatchText.push("api.tx.xyk.multiswapSellAsset(", path, mgxSwaps[n][1], mgxSwaps[n][2], ")")
    }

    let swapExtrinsic = exchangeDatas["MGX"]["api"].tx.xyk.multiswapSellAsset(path, mgxSwaps[n][1], mgxSwaps[n][2])
    mgxSwapsForBatch.push(swapExtrinsic)
  }

  let karSwapsForBatch = []
  let karSwapsForBatchText = []
  for (let n = 0; n < karSwaps.length; n++) {

    let path = karSwaps[n][0]

    console.log("path", path)

    karSwapsForBatchText.push("api.tx.dex.swapWithExactSupply(", path, karSwaps[n][1], karSwaps[n][2], ")")
    let swapExtrinsic = exchangeDatas["KAR"]["api"].tx.dex.swapWithExactSupply(path, karSwaps[n][1], karSwaps[n][2])
    karSwapsForBatch.push(swapExtrinsic)
  }

  console.log("mgxSwapsForBatch", JSON.stringify(mgxSwapsForBatchText, null, 4))
  console.log("api.tx.utility.batch(mgxSwapsForBatch)")
  console.log("karSwapsForBatch", JSON.stringify(karSwapsForBatchText, null, 4))
  console.log("+++++++++++++++++++++++++++++")

  let mgxHash = ""
  let mgxHash1 = ""
  let karHash = ""
  let txPromises = []

  let txKarOngoing = true
  let txMgxOngoing = true
  let txMgxOngoing1 = true
  let participatedExchanges = []

  let txKarOk = false
  let txMgxOk = false
  let txMgxOk1 = false

  if (mgxSwapsForBatch.length > 0) {
    participatedExchanges.push("MGX")

    if (source == "txPool") {
      console.log("waiting for new block")
      const wait = await waitForNewBlock(exchangeDatas["MGX"]["api"], 1)
    }

    if (mgxSwapsForBatch.length == 1) {
      txMgxOngoing1 = false
      const txMgx = mgxSwapsForBatch[0].signAndSend(accounts["MGX"], (result) => {
        if (result.txHash) {
          let txHash = result.txHash.toString()
          mgxHash = txHash

          console.log(new Date().toISOString(), "MGX HASH ", txHash)
        }
        if (result.status.isInBlock) {
          result.events.forEach(({ event: { data, method, section }, phase }) => {
            console.log('\t', phase.toString(), `: ${section}.${method}`, data.toString());
            if (section == "xyk" && data[0]) {
              console.log("AMIN", mgxSwaps[0][1])
              if (data[0] == mgxAddress && data[2] == mgxSwaps[0][1]) {

                console.log('\t', phase.toString(), `: ${section}.${method}`, data.toString());
                txMgxOk = true
                txMgxOk1 = true
              }
            }
          });
          console.log(`MGX Transaction included at blockHash ${result.status.asInBlock}`);
        } else if (result.status.isFinalized) {
          console.log(`MGX Transaction finalized at blockHash ${result.status.asFinalized}`);
          txPromises.push(txMgx)
          txMgxOngoing = false

        }
      });
      txPromises.push(txMgx)
    }

    else {
      let nonce = (
        await exchangeDatas["MGX"]["api"].query.system.account(
          mgxAddress
        )
      ).nonce.toNumber();

      let options = {
        nonce: nonce,
      };
      const txMgx = mgxSwapsForBatch[0].signAndSend(accounts["MGX"], options, (result) => {
        if (result.txHash) {
          let txHash = result.txHash.toString()
          mgxHash = txHash

          console.log(new Date().toISOString(), "MGX HASH ", txHash)
        }
        if (result.status.isInBlock) {
          result.events.forEach(({ event: { data, method, section }, phase }) => {
            console.log('\t', "MGX", phase.toString(), `: ${section}.${method}`, data.toString());
            if (section == "xyk" && data[0] && method == "AssetsSwapped") {
              console.log("AMIN", mgxSwaps[0][1])
              if (data[0] == mgxAddress && data[2] == mgxSwaps[0][1]) {

                console.log('\t', phase.toString(), `: ${section}.${method}`, data.toString());
                txMgxOk = true

              }
            }
          });
          console.log(`MGX Transaction 0 included at blockHash ${result.status.asInBlock}`);
        } else if (result.status.isFinalized) {
          console.log(`MGX Transaction 0 finalized at blockHash ${result.status.asFinalized}`);
          txPromises.push(txMgx)
          txMgxOngoing = false

        }
      });
      txPromises.push(txMgx)

      let options1 = {
        nonce: nonce + 1,
      };
      const txMgx1 = mgxSwapsForBatch[0].signAndSend(accounts["MGX"], options1, (result) => {
        if (result.txHash) {
          let txHash = result.txHash.toString()
          mgxHash1 = txHash

          console.log(new Date().toISOString(), "MGX 1 HASH ", txHash)
        }
        if (result.status.isInBlock) {
          result.events.forEach(({ event: { data, method, section }, phase }) => {
            console.log('\t', "MGX", phase.toString(), `: ${section}.${method}`, data.toString());
            if (section == "xyk" && data[0]) {
              console.log("AMIN", mgxSwaps[1][1])
              if (data[0] == mgxAddress && data[2] == mgxSwaps[1][1]) {

                console.log('\t', phase.toString(), `: ${section}.${method}`, data.toString());

                txMgxOk1 = true
              }
            }
          });
          console.log(`MGX Transaction 1 included at blockHash ${result.status.asInBlock}`);
        } else if (result.status.isFinalized) {
          console.log(`MGX Transaction 1 finalized at blockHash ${result.status.asFinalized}`);
          txPromises.push(txMgx)
          txMgxOngoing1 = false

        }
      });
      txPromises.push(txMgx1)

    }

  }
  else {
    txMgxOk = true
    txMgxOk1 = true
    txMgxOngoing = false
    txMgxOngoing1 = false
  }

  let karTip = "0"
  if (karSwapsForBatch.length > 0) {
    participatedExchanges.push("KAR")
    const batchExtrinsic = exchangeDatas["KAR"]["api"].tx.utility.batchAll(karSwapsForBatch)

    if (source == "dex") {
      karTip = "100000000000"
    }

    let options = {
      tip: karTip.toString(),
    };
    const txKar = batchExtrinsic.signAndSend(accounts["KAR"], options, (result) => {
      if (result.txHash) {
        let txHash = result.txHash.toString()
        karHash = txHash
        console.log(new Date().toISOString(), "KAR HASH ", txHash)
      }
      if (result.status.isInBlock) {
        result.events.forEach(({ event: { data, method, section }, phase }) => {
          console.log('\t', " KAR", phase.toString(), `: ${section}.${method}`, data.toString());
          if (section == "dex" && data[0]) {
            if (data[2]) {
              console.log("KAR AMIN", karSwaps[0][1], data[2][0].toString())
              if (data[0] == karAddress && data[2][0].toString() == karSwaps[0][1]) {

                console.log("aaaaaaaaa", '\t', phase.toString(), `: ${section}.${method}`, data.toString());
                txKarOk = true
              }
            }
          }
        });
      } else if (result.status.isFinalized) {
        console.log(`KAR Transaction finalized at blockHash ${result.status.asFinalized}`);
        txKarOngoing = false
      }
    });
    txPromises.push(txKar)
  }
  else {
    txKarOk = true
    txKarOngoing = false
  }
  let hashes = []

  await Promise.all(txPromises).then((results) => {

  })

  console.log(participatedExchanges)
  console.log("WHILE START")
  while (txMgxOngoing || txMgxOngoing1 || txKarOngoing) {

    if (source == "dex") {
      let extrinsics = await exchangeDatas["KAR"]["api"].rpc.author
        .pendingExtrinsics()
        .catch((error) => {
          console.log(
            new Date().toISOString() + " " + "api" + dex + "disconnected"
          );
        });

      if (extrinsics.length > 1) {
        for (let n = 0; n < extrinsics.length; n++) {
          let tip = new bn(extrinsics[n].tip)
          let signer = extrinsics[n].signer.toString()
          console.log("RACING", extrinsics[n].signer.toString(), tip, karTip)
          if (signer != karAddress && tip.isGreaterThan(new bn(karTip))) {

            let oldKarTip = karTip
            const batchExtrinsic = exchangeDatas["KAR"]["api"].tx.utility.batch(karSwapsForBatch)
            karTip = tip.plus(new bn(10000000000))
            console.log("RACING NEEDED, replacing tx from to ", oldKarTip, karTip)

            let options = {
              tip: karTip.toString(),
            };
            const txKar = batchExtrinsic.signAndSend(accounts["KAR"], options, (result) => {
              if (result.txHash) {
                let txHash = result.txHash.toString()
                karHash = txHash
                console.log("KAR HASH ", txHash)
              }
              if (result.status.isInBlock) {
              } else if (result.status.isFinalized) {
                console.log(`KAR Transaction finalized at blockHash ${result.status.asFinalized}`);
                txKarOngoing = false
              }
            });

          }
        }
      }

    }

    console.log(new Date().toISOString(), txMgxOngoing, txMgxOngoing1, txKarOngoing)
    await timeoutPromise(500)
  }
  hashes[0] = mgxHash
  hashes[1] = karHash
  hashes[2] = mgxHash1
  console.log("WHILE END")
  let slackString = txKarOk + " " + txMgxOk + " " + txMgxOk1
  slack(slackString)
  return hashes
}

const getOurTokenAmount = async (token, exchangeDatas, tokenPairs) => {

  let tokenAmounts = {}
  for (let exchange in exchangeDatas) {
    if (!tokenPairs[exchange][token]) {
      tokenAmounts[exchange] = new bn(0)
    }
    else {
      if (exchange == "KAR") {
        tokenAmounts["KAR"] = new bn(0)

        let tokenToUpdate = token
        if (translationTable[token]) {
          tokenToUpdate = translationTable[token]
        }
        let tokenNameArray = tokenToUpdate.toString().split(" ")
        let tokenType = tokenNameArray[0]
        let tokenName = tokenNameArray[1]
        let karToken = {}
        karToken[tokenType] = tokenName

        if (tokenName == "KAR") {
          tokenAmounts["KAR"] = await exchangeDatas["KAR"]["api"].query.system.account(karAddress)
          tokenAmounts["KAR"] = new bn(tokenAmounts["KAR"].data.free).minus(new bn("5000000000000"))
        }
        else {
          tokenAmounts["KAR"] = await exchangeDatas["KAR"]["api"].query.tokens.accounts(karAddress, karToken)
          tokenAmounts["KAR"] = new bn(tokenAmounts["KAR"].free)
        }
      }

      if (exchange == "MGX") {
        tokenAmounts["MGX"] = new bn(0)
        tokenAmounts["MGX"] = await exchangeDatas["MGX"]["api"].query.tokens.accounts(mgxAddress, token)
        tokenAmounts["MGX"] = new bn(tokenAmounts["MGX"].free)
        if (new bn(token).isEqualTo(new bn(0))) {
          tokenAmounts["MGX"] = new bn(tokenAmounts["MGX"]).minus(new bn("10000000000000000000"))
        }
      }
    }
  }
  return tokenAmounts
}

const getTokensAmountsOffline = (tokens, exchangeDatas, tokensWeHaveByExchange) => {

  let tokenAmounts = {}
  let tokenAmount = new bn(0)
  for (let n = 0; n < tokens.length; n++) {
    tokenAmount = new bn(0)
    for (let exchange in exchangeDatas) {
      if (tokensWeHaveByExchange[exchange][tokens[n]]) {
        tokenAmount = tokenAmount.plus(new bn(tokensWeHaveByExchange[exchange][tokens[n]]))
      }
    }
    tokenAmounts[tokens[n]] = tokenAmount
  }
  console.log("----------------")
  console.log(JSON.stringify(tokenAmounts, null, 4))
  return tokenAmounts
}

const getTokensAmountsOnline = async (tokens, exchangeDatas, tokenPairs) => {
  let tokenAmounts = {}
  for (let n = 0; n < tokens.length; n++) {
    let amounts = await getOurTokenAmount(tokens[n], exchangeDatas, tokenPairs)
    tokenAmounts[tokens[n]] = new bn(amounts["KAR"]).plus(new bn(amounts["MGX"]))
  }
  return tokenAmounts
}

const getTokensUSDValue = (tokens, tokenPairs, ksmPrice) => {
  let tokensUsdValue = new bn(0)
  for (const [token, amount] of Object.entries(tokens)) {
    let tokenPrice = new bn(0)
    if (tokenPairs["MGX"][token]) {
      tokenPrice = convertToUsd(token, amount, tokenPairs, "MGX", ksmPrice)
    }
    else {
      tokenPrice = convertToUsd(token, amount, tokenPairs, "KAR", ksmPrice)
    }
    console.log(token, amount, tokenPrice)
    tokensUsdValue = tokensUsdValue.plus(tokenPrice)
  }
  return tokensUsdValue
}

main()

