import { BigNumber as bn } from "BigNumber.js";
export const amountOut = (
  amountIn,
  reserveIn,
  reserveOut,
  slip
) => {
  const amountOut = new bn(amountIn)
    .times(new bn(997))
    .times(new bn(reserveOut))
    .div(
      new bn(reserveIn)
        .times(new bn(1000))
        .plus(new bn(amountIn).times(new bn(997)))
    ).integerValue(bn.ROUND_DOWN);

  const amountOut_withSlip = amountOut
    .times(new bn(100).minus(new bn(slip)))
    .div(new bn(100))
    .decimalPlaces(0);
  return new bn(amountOut_withSlip);
};

export const amountOutNoFee = (
  amountIn,
  reserveIn,
  reserveOut,
  slip
) => {
  const amountOut = new bn(amountIn)
    .times(new bn(1000))
    .times(new bn(reserveOut))
    .div(
      new bn(reserveIn)
        .times(new bn(1000))
        .plus(new bn(amountIn).times(new bn(1000)))
    ).integerValue(bn.ROUND_DOWN);

  const amountOut_withSlip = amountOut
    .times(new bn(100).minus(new bn(slip)))
    .div(new bn(100))
    .decimalPlaces(0);
  return new bn(amountOut_withSlip);
};

export const amountIn = (
  amountOut,
  reserveIn,
  reserveOut,
  slip
) => {
  const amountIn = new bn(amountOut)
    .times(new bn(reserveIn))
    .times(new bn(1000))
    .div(new bn(reserveOut).minus(new bn(amountOut)).times(new bn(997)))
    .plus(new bn(1));

  const amountIn_withSlip = amountIn
    .times(new bn(100).minus(new bn(slip)))
    .div(new bn(100))
    .integerValue(bn.ROUND_DOWN);
  return new bn(amountIn_withSlip);
};

export const maxFrontRunAmount = (
  amountI,
  reserveI,
  reserveOu,
  minAmountOu
) => {
  const amountIn = new bn(amountI);
  const reserveIn = new bn(reserveI);
  const reserveOut = new bn(reserveOu);
  const minAmountOut = new bn(minAmountOu);

  const B = new bn(-994009)
    .times(amountIn)
    .times(minAmountOut)
    .minus(new bn(1997000).times(reserveIn).times(minAmountOut));
  const D1 = new bn(994009)
    .times(new bn(994009))
    .times(amountIn)
    .times(amountIn)
    .times(minAmountOut)
    .times(minAmountOut);
  const D2 = new bn(1997000)
    .times(new bn(1997000))
    .times(reserveIn)
    .times(reserveIn)
    .times(minAmountOut)
    .times(minAmountOut);
  const D3 = new bn(3988000000000)
    .times(reserveIn)
    .times(reserveIn)
    .times(minAmountOut)
    .times(minAmountOut);
  const D4 = new bn(5964054000)
    .times(amountIn)
    .times(reserveIn)
    .times(minAmountOut)
    .times(minAmountOut);
  const D5 = new bn(3976036000000)
    .times(reserveIn)
    .times(reserveOut)
    .times(amountIn)
    .times(minAmountOut);

  const D = D1.plus(D2).minus(D3).minus(D4).plus(D5);
  const SqrtD = D.sqrt();
  const AC_4 = new bn(1994000).times(new bn(minAmountOut));
  const maxFrontRunAmount = B.plus(SqrtD).div(AC_4);

  return new bn(maxFrontRunAmount).decimalPlaces(0);
};

export const expectedProfit = (
  amountIn_frontru,
  amountIn_trad,
  reserveI,
  reserveOu,
  slipFRn,
  slipBSn
) => {
  const amountIn_frontrun = new bn(amountIn_frontru);
  const amountIn_trade = new bn(amountIn_trad);
  const reserveIn = new bn(reserveI);
  const reserveOut = new bn(reserveOu);
  const slipFR = new bn(slipFRn);
  const slipBS = new bn(slipBSn);

  const amountOut_frontrun_num = amountIn_frontrun
    .times(new bn("997"))
    .times(reserveOut);
  const amountOut_frontrun_denom = reserveIn
    .times(new bn(1000))
    .plus(amountIn_frontrun.times(new bn(997)));
  const amountOut_frontrun = amountOut_frontrun_num.div(
    amountOut_frontrun_denom
  );

  const amountOut_frontrun_withSlip = amountOut_frontrun
    .times(new bn(100).minus(new bn(slipFR)))
    .div(new bn(100));

  const reserveIn_AF = reserveIn.plus(amountIn_frontrun);
  const reserveOut_AF = reserveOut.minus(amountOut_frontrun);

  const amountOut_trade_num = amountIn_trade
    .times(new bn("997"))
    .times(reserveOut_AF);
  const amountOut_trade_denom = reserveIn_AF
    .times(new bn(1000))
    .plus(amountIn_trade.times(new bn(997)));
  const amountOut_trade = amountOut_trade_num.div(amountOut_trade_denom);

  const reserveIn_AT = reserveIn_AF.plus(amountIn_trade);
  const reserveOut_AT = reserveOut_AF.minus(amountOut_trade);

  const amountOut_tradeBack_num = amountOut_frontrun_withSlip
    .times(new bn("997"))
    .times(reserveIn_AT);
  const amountOut_tradeBack_denom = reserveOut_AT
    .times(new bn(1000))
    .plus(amountOut_frontrun_withSlip.times(new bn(997)));
  const amountOut_tradeBack = amountOut_tradeBack_num.div(
    amountOut_tradeBack_denom
  );

  const amountOut_tradeBack_withSlip = amountOut_tradeBack
    .times(new bn(100).minus(new bn(slipBS)))
    .div(new bn(100));

  const expectedProfit = amountOut_tradeBack_withSlip
    .minus(amountIn_frontrun)
    .decimalPlaces(0);

  return new bn(expectedProfit).decimalPlaces(0);
};

