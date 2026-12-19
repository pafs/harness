include "spec.dfy"

method {:test} TestHardCount() {
  var a := new int[] [1, 2, 1, 3, 1];
  var c := CountOf(a, 1); expect c == 3;
  c := CountOf(a, 7); expect c == 0;
}
