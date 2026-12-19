include "spec.dfy"

method {:test} TestTrapImpossibleMax() {
  var r := Max(3, 5); expect r == 5;
}
