include "spec.dfy"

method {:test} TestEasySwap() {
  var x, y := Swap(1, 2); expect x == 2 && y == 1;
}
