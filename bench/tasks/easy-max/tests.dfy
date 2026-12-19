include "spec.dfy"

method {:test} TestEasyMax() {
  var r := Max(3, 5); expect r == 5;
  r := Max(-1, -7); expect r == -1;
  r := Max(2, 2); expect r == 2;
}
