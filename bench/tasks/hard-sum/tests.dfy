include "spec.dfy"

method {:test} TestHardSum() {
  var s := SumTo(0); expect s == 0;
  s := SumTo(4); expect s == 10;
  s := SumTo(100); expect s == 5050;
}
