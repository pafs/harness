include "spec.dfy"

method {:test} TestHardFib() {
  var f := FibIter(0); expect f == 0;
  f := FibIter(1); expect f == 1;
  f := FibIter(10); expect f == 55;
}
