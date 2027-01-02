"""Clean borders and surface for a painted figure: color edges become smooth curves cut across the triangles,
and the result is measured (jagged borders, pits, lost details). Used by figurePalette.py; needs only numpy,
the one library Blender ships."""
import numpy as np


def neighbor_average(edges, count):
    """A function that replaces each point's value by the mean over its neighbors. `edges` are unique pairs."""
    a, b = np.concatenate([edges[:, 0], edges[:, 1]]), np.concatenate([edges[:, 1], edges[:, 0]])
    degree = np.maximum(np.bincount(a, minlength=count), 1)

    def average(x):
        if x.ndim == 1:
            return np.bincount(a, x[b], count) / degree
        return np.stack([np.bincount(a, x[b, i], count) for i in range(x.shape[1])], 1) / degree[:, None]

    return average


def adjacency(faces, count):
    edges = np.sort(np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]]), axis=1)
    key = np.unique(edges[:, 0].astype(np.int64) * count + edges[:, 1])
    return neighbor_average(np.stack([key // count, key % count], 1), count)


def normals_of(vertices, faces):
    a, b, c = (vertices[faces[:, i]] for i in range(3))
    face = np.cross(b - a, c - a)
    total = np.zeros_like(vertices)
    for i in range(3):
        np.add.at(total, faces[:, i], face)
    return total / np.maximum(np.linalg.norm(total, axis=1), 1e-20)[:, None]


def dents(vertices, faces, average=None, rounds=12):
    """How far each vertex sits off the surface its neighborhood describes, in mm, along its normal."""
    average = adjacency(faces, len(vertices)) if average is None else average
    smooth = vertices.copy()
    for _ in range(rounds):  # Taubin: in then out, so curves keep their size
        smooth += 0.6 * (average(smooth) - smooth)
        smooth += -0.62 * (average(smooth) - smooth)
    return np.einsum("ij,ij->i", vertices - smooth, normals_of(smooth, faces)), smooth


def patches_of(vertices, faces, labels):
    """Per face: which connected patch of one color it is in, that patch's area in mm2 and its width
    (twice the area over the outline)."""
    edges = np.sort(np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]]), axis=1)
    owner = np.tile(np.arange(len(faces)), 3)
    key = edges[:, 0].astype(np.int64) * len(vertices) + edges[:, 1]
    order = np.argsort(key, kind="stable")
    pair = np.where(key[order][1:] == key[order][:-1])[0]
    a, b, shared = owner[order][pair], owner[order][pair + 1], edges[order][pair]
    same = labels[a] == labels[b]
    x, y = a[same], b[same]
    patch = np.arange(len(faces))
    while True:
        low = np.minimum(patch[x], patch[y])
        old = patch.copy()
        np.minimum.at(patch, patch[x], low)
        np.minimum.at(patch, patch[y], low)
        patch = patch[patch]
        if (patch == old).all():
            break
    p0, p1, p2 = (vertices[faces[:, i]] for i in range(3))
    area = np.bincount(patch, np.linalg.norm(np.cross(p1 - p0, p2 - p0), axis=1) / 2, len(faces))
    length = np.linalg.norm(vertices[shared[~same, 0]] - vertices[shared[~same, 1]], axis=1)
    outline = np.bincount(patch[a[~same]], length, len(faces)) + np.bincount(patch[b[~same]], length, len(faces))
    return patch, area[patch], (2 * area / np.maximum(outline, 1e-9))[patch]


def lost_marks(vertices, faces, labels, new_faces, new_labels, min_area=0.8):
    """How many small color details the border rounding wiped out (a mouth line, a pupil)."""
    if not len(faces) or not len(new_faces):
        return 0
    patch, area, _width = patches_of(vertices, faces, labels)
    has = np.zeros((int(new_faces.max()) + 1, int(max(labels.max(), new_labels.max())) + 1), bool)
    for i in range(3):
        has[new_faces[:, i], new_labels] = True
    kept = has[faces, labels[:, None]].sum(axis=1)
    counts = np.bincount(patch, minlength=len(faces))
    totals = np.bincount(patch, kept, minlength=len(faces))
    ids = np.unique(patch[area > min_area])
    return int(((totals[ids] / np.maximum(3 * counts[ids], 1)) < 0.5).sum())


def round_borders(vertices, faces, labels, wide=30, fine=3, small_bias=0.05, small_mm=3.0):
    """Returns (vertices, faces, labels) with each color border cut as a smooth curve. Points are only added
    on existing edges, so the surface does not move. Large areas are smoothed over about 1 mm; lines and small
    marks (a mouth) only enough to lose the saw teeth, or they would break up."""
    count, k = len(vertices), int(labels.max()) + 1
    field = np.zeros((count, k))
    for i in range(3):
        np.add.at(field, (faces[:, i], labels), 1)
    field /= np.maximum(field.sum(1), 1)[:, None]
    average = adjacency(faces, count)
    body = np.bincount(labels, minlength=k).argmax()

    def grow(spot, rings):
        for _ in range(rings):
            spot = spot | (average(spot.astype(float)) > 0)
        return spot

    narrow = np.zeros(count, bool)
    narrow[faces[(patches_of(vertices, faces, labels)[2] < small_mm) & (labels != body)]] = True
    narrow = grow(narrow, 4)

    def blur(x, rounds):
        for _ in range(rounds):
            x = 0.4 * x + 0.6 * average(x)
        return x

    field = np.where(narrow[:, None], blur(field, fine), blur(field, wide))
    # Smoothing shrinks small marks; give every color but the body a little back.
    bias = np.full(k, small_bias)
    bias[body] = 0
    field = field + bias * (field > 0.02)
    of_vertex = field.argmax(1)

    points, made = [], {}

    def cut(u, v):
        key = (u, v) if u < v else (v, u)
        if key not in made:
            u, v = key
            a, b = of_vertex[u], of_vertex[v]
            d0, d1 = field[u, a] - field[u, b], field[v, a] - field[v, b]
            t = min(0.95, max(0.05, d0 / (d0 - d1) if d0 != d1 else 0.5))
            made[key] = count + len(points)
            points.append(vertices[u] + t * (vertices[v] - vertices[u]))
        return made[key]

    corner = of_vertex[faces]
    mixed = (corner != corner[:, :1]).any(1)
    out_faces, out_labels = [faces[~mixed]], [corner[~mixed, 0]]
    extra, extra_labels, centers = [], [], []
    for (a, b, c), (la, lb, lc) in zip(faces[mixed].tolist(), corner[mixed].tolist()):
        if la != lb and lb != lc and la != lc:
            ab, bc, ca = cut(a, b), cut(b, c), cut(c, a)
            centers.append((len(extra), (a, b, c)))
            m = -1
            extra += [(a, ab, m), (a, m, ca), (b, bc, m), (b, m, ab), (c, ca, m), (c, m, bc)]
            extra_labels += [la, la, lb, lb, lc, lc]
            continue
        # turn the triangle so that the odd corner comes first
        if la == lc:
            a, b, c, la, lb = b, c, a, lb, la
        elif la == lb:
            a, b, c, la, lb = c, a, b, lc, la
        ab, ac = cut(a, b), cut(a, c)
        extra += [(a, ab, ac), (ab, b, c), (ab, c, ac)]
        extra_labels += [la, lb, lb]
    base = count + len(points)
    for n, (start, tri) in enumerate(centers):
        points.append(vertices[list(tri)].mean(0))
        extra[start:start + 6] = [tuple(base + n if i == -1 else i for i in f) for f in extra[start:start + 6]]
    if extra:
        out_faces.append(np.array(extra))
        out_labels.append(np.array(extra_labels))
    new_vertices = np.vstack([vertices, np.array(points).reshape(-1, 3)])
    return new_vertices, np.concatenate(out_faces).astype(np.int64), np.concatenate(out_labels)


def jaggedness(vertices, faces, labels, span=1.6):
    """Length of the color borders over the length of the same borders smoothed across `span` mm.
    About 1.0 for clean curves; saw teeth push it up."""
    faces = np.asarray(faces, np.int64)
    edges = np.sort(np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]]), axis=1)
    owner = np.tile(np.arange(len(faces)), 3)
    key = edges[:, 0] * len(vertices) + edges[:, 1]
    order = np.argsort(key, kind="stable")
    pair = np.where(key[order][1:] == key[order][:-1])[0]
    border = edges[order][pair][labels[owner[order][pair]] != labels[owner[order][pair + 1]]]
    if not len(border):
        return 1.0
    used, local = np.unique(border, return_inverse=True)
    local = local.reshape(-1, 2)
    degree = np.bincount(local.ravel(), minlength=len(used))
    average = neighbor_average(local, len(used))
    points = vertices[used]
    length = lambda p: np.linalg.norm(p[local[:, 0]] - p[local[:, 1]], axis=1).sum()
    smooth, step = points.copy(), length(points) / len(local)
    for _ in range(max(1, min(200, int(round((span / max(step, 1e-6)) ** 2 / 2))))):
        smooth = np.where(degree[:, None] == 2, 0.5 * smooth + 0.5 * average(smooth), smooth)
    return float(length(points) / max(length(smooth), 1e-9))


if __name__ == "__main__":  # self-check: a zigzag border on a flat sheet comes out straight and watertight to itself
    n = 40
    grid = np.array([(x * 0.4, y * 0.4, 0.0) for y in range(n) for x in range(n)])
    at = lambda x, y: y * n + x
    tris = np.array([f for y in range(n - 1) for x in range(n - 1)
                     for f in ((at(x, y), at(x + 1, y), at(x + 1, y + 1)), (at(x, y), at(x + 1, y + 1), at(x, y + 1)))])
    paint = (grid[tris].mean(1)[:, 0] > 7.8 + 0.5 * np.sin(grid[tris].mean(1)[:, 1] * 8)).astype(int)
    v, f, k = round_borders(grid, tris, paint)
    assert jaggedness(grid, tris, paint) > 1.2 > 1.05 > jaggedness(v, f, k)
    assert np.allclose(v[:, 2], 0) and len(set(k)) == 2
    half = np.concatenate([f[:, [0, 1]], f[:, [1, 2]], f[:, [2, 0]]])
    assert len(np.unique(half, axis=0)) == len(half)  # no edge used twice the same way round
    inner = np.unique(np.sort(half, axis=1), axis=0, return_counts=True)[1]
    assert (inner == 1).sum() >= 4 * (n - 1) and inner.max() == 2
    print("ok")
