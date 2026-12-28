interface OpenOptions {
  multiple?: boolean;
  directory?: boolean;
  filters?: { extensions: string[] }[];
}

export async function open({ multiple, directory, filters }: OpenOptions = {}) {
  if (directory) throw new Error('Directory selection: desktopOnly');
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = !!multiple;
  input.accept = filters?.flatMap(filter => filter.extensions.map(ext => '.' + ext)).join(',') ?? '';
  return new Promise<File[] | File | null>(resolve => {
    input.oncancel = () => resolve(null);
    input.onchange = () => {
      const files = Array.from(input.files!);
      resolve(multiple ? files : files[0] ?? null);
    };
    input.click();
  });
}

// The download attribute suggests a name. The browser chooses the destination.
export async function save({ defaultPath }: { defaultPath: string }) {
  return defaultPath;
}
