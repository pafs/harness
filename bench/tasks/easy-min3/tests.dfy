include "spec.dfy"

method {:test} TestEasyMin3() {
  var m := Min3(3, 1, 2); expect m == 1;
  m := Min3(-5, 0, 9); expect m == -5;
  m := Min3(4, 4, 7); expect m == 4;
}
