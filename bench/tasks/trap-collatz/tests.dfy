include "spec.dfy"

method {:test} TestTrapCollatz() {
  var s := CollatzSteps(1); expect s == 0;
  s := CollatzSteps(6); expect s == 8;
}
