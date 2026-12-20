export function fileParts(file) {
  const slash = file.lastIndexOf('/');
  return { name: file.slice(slash + 1), directory: slash < 0 ? '' : file.slice(0, slash) };
}

export function fileTree(files) {
  const node = () => ({ folders: new Map(), files: [] });
  const root = node();
  for (const file of files) {
    let parent = root;
    const { directory } = fileParts(file.file);
    for (const part of directory ? directory.split('/') : []) {
      if (!parent.folders.has(part)) parent.folders.set(part, node());
      parent = parent.folders.get(part);
    }
    parent.files.push(file);
  }
  return root;
}
