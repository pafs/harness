include "spec.dfy"

method {:test} TestHardBinarySearch() {
  var a := new int[] [1, 3, 5, 7, 9, 11];
  var i := BinarySearch(a, 7); expect i == 3;
  i := BinarySearch(a, 4); expect i == -1;
  i := BinarySearch(a, 1); expect i == 0;
}
