// Link the instrumented entrypoint into the synthetic protocol executable.
int start_helper(int argc, char **argv);

int main(int argc, char **argv)
{
    return start_helper(argc, argv);
}
