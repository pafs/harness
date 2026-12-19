include "spec.dfy"

method {:test} TestTrapIsqrt() {
  var r := ISqrt(10); expect r == 3;
  r := ISqrt(16); expect r == 4;
  r := ISqrt(0); expect r == 0;
}
