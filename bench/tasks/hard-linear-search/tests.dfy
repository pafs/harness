include "spec.dfy"

method {:test} TestHardLinearSearch() {
  var a := new int[] [4, 8, 15];
  var i := Find(a, 8); expect i == 1;
  i := Find(a, 3); expect i == -1;
}
