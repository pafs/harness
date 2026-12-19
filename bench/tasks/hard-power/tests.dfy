include "spec.dfy"

method {:test} TestHardPower() {
  var p := PowIter(2, 10); expect p == 1024;
  p := PowIter(-3, 3); expect p == -27;
  p := PowIter(7, 0); expect p == 1;
}
