include "spec.dfy"

method {:test} TestTrapSumSquares() {
  var s := SumSquares(3); expect s == 14;
  s := SumSquares(10); expect s == 385;
}
