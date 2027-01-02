#include <fcntl.h>
#include <linux/kvm.h>
#include <stdio.h>
#include <sys/ioctl.h>
#include <unistd.h>

int main(void) {
    int kvm = open("/dev/kvm", O_RDWR | O_CLOEXEC);
    if (kvm == -1) {
        perror("KVM unavailable");
        return 1;
    }

    if (ioctl(kvm, KVM_GET_API_VERSION, 0) != KVM_API_VERSION) {
        fputs("Incompatible KVM API\n", stderr);
        return 1;
    }

    int vm = ioctl(kvm, KVM_CREATE_VM, 0);
    if (vm == -1) {
        perror("KVM_CREATE_VM failed");
        return 1;
    }

    close(vm);
    close(kvm);
    puts("KVM_CREATE_VM passed");
    return 0;
}
