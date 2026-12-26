/** Each exact grant uses one range. Alternating exact exceptions leave 512 public intervals. */
export function fragmentedNetworkPolicy() {
  const grant = {
    id: "reports",
    binary: "/**",
    host: "reports.example.org",
    ports: [{ from: 1, to: 1024 }],
  };
  const additions = Array.from({ length: 513 }, (_, index) => ({
    ...grant,
    id: `reports-${index}`,
  }));
  const ceiling = [
    { ...grant, host: "*.example.org" },
    ...Array.from({ length: 32 }, (_, group) => ({
      ...grant,
      id: `private-${group}`,
      ports: Array.from({ length: 16 }, (_, index) => {
        const port = 2 * (group * 16 + index + 1);
        return { from: port, to: port };
      }),
    })),
  ];
  return { grant, additions, ceiling };
}
