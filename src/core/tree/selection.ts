// What Compare Selected reads from the History view: the selected version rows of the view the user sees.
import type { Version } from '../../model';
import type { TreeNode } from './nodes';

/** The parts of a `TreeView` the selection needs. */
export interface SelectableView {
  readonly visible: boolean;
  readonly selection: readonly TreeNode[];
}

/**
 * The versions of the version rows selected in the first visible view of `views`, in selection order. Other rows in
 * the selection are skipped. No visible view: the first view's selection, so callers list first the view they prefer.
 */
export function selectedVersions(views: readonly SelectableView[]): Version[] {
  const view = views.find((candidate) => candidate.visible) ?? views[0];
  if (view === undefined) {
    return [];
  }
  return view.selection.flatMap((node) => (node.kind === 'version' ? [node.version] : []));
}
