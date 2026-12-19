include "spec.dfy"

method {:test} TestTrapDiv() {
  var q := Div(6, 3); expect q == 2;
}
