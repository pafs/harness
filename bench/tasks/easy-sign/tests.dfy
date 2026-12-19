include "spec.dfy"

method {:test} TestEasySign() {
  var s := Sign(7); expect s == 1;
  s := Sign(-2); expect s == -1;
  s := Sign(0); expect s == 0;
}
