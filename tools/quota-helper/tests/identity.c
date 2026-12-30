// Exercise the pure Linux status field parser using fabricated process records.
#include "../identity.c"
#include <assert.h>

int main(void)
{
    assert(status_field("Uid:\t101 101 101 101\n", 101, 201) == 1);
    assert(status_field("Gid:\t201 201 201 201\n", 101, 201) == 2);
    assert(!status_field("Uid:\t102 101 101 101\n", 101, 201));
    assert(!status_field("Uid:\t101 102 101 101\n", 101, 201));
    assert(!status_field("Uid:\t101 101 0 101\n", 101, 201));
    assert(!status_field("Uid:\t101 101 101 0\n", 101, 201));
    assert(!status_field("Gid:\t201 201 201\n", 101, 201));
    assert(!status_field("Uid:\t101 101 101 101 102\n", 101, 201));
    assert(!status_field("CapPrm:\t0000000000000001\n", 101, 201));
    assert(!status_field("CapEff:\t0000000000200000\n", 101, 201));
    assert(!status_field("CapAmb:\t0000000000000002\n", 101, 201));
    assert(!status_field("CapInh:\tbad\n", 101, 201));
}
