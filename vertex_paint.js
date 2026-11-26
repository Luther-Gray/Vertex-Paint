(function () {
  let pluginInstance = null;
  let onUndoRedoHandler = null;
  let eventListeners = [];
  let hoverMarker = null;
  let brushOutlineEl = null;
  let vertexColorsProperty = null;

  let originalUpdateGeometry = null;

  let screenPosCache = null;
  let occlusionCache = null;
  const _raycaster = new THREE.Raycaster();

  let lastPointerPos = null;
  let savedCanvasBrushOutlineVisible = null;
  let pointerTracker = null;

  const UV_DECL = /(?:centroid\s+)?varying\s+vec2\s+vUv\s*;/;
  const UV_ASSIGN = /\bvUv\s*=\s*uv\s*;/;
  const SAMPLE = /vec4\s+(\w+)\s*=\s*texture(?:2D)?\s*\(\s*map\s*,\s*vUv\s*\)\s*;/;

  let originalGLTFCompile = null;
  let originalGLTFParse = null;
  let exportingVC = false;

  function _invalidateCaches() {
    screenPosCache = null;
    occlusionCache = null;
  }

  Plugin.register("vertex_paint", {
    title: "Vertex Paint",
    author: "Luther Gray",
    icon: "fa-circle-nodes",
    description:
      "Vertex painting plugin for Blockbench using native color palettes, brush size, softness falloff, opacity control, bucket fill, eraser, and display toggle.",
    about:
      "# 👁️ Vertex Paint\n" +
      "Vertex Paint brings native 3D vertex painting to Blockbench! It features three dedicated tools and full viewport controls:\n\n" +
      "1. **Vertex Paint Tool**: Paint mesh vertices using standard brush size, softness falloff, and opacity controls (Ctrl key also acts as an erase shortcut).\n" +
      "2. **Vertex Paint Bucket**: Instantly fill selected vertices, faces, or mesh elements using your active palette color and opacity settings.\n" +
      "3. **Vertex Paint Eraser**: Dedicated eraser tool to cleanly erase mesh vertex colors back to neutral white with brush size and opacity falloff.\n\n" +
      "Includes view & tool options:\n" +
      "- **Toggle Vertex Colors (Eye Icon)**: View Menu setting to switch vertex color visibility on/off at any time.\n" +
      "- **Ignore Depth**: Paint through occluded surfaces.\n" +
      "- **Buildup / Airbrush**: Accumulate paint continuously within a single stroke.",
    version: "1.5.0",
    min_version: "4.8.0",
    variant: "both",

    onload() {
      pluginInstance = this;

      // Track last pointer position across the window so tools can position outline immediately
      pointerTracker = (e) => {
        lastPointerPos = { clientX: e.clientX, clientY: e.clientY };
      };
      window.addEventListener("pointermove", pointerTracker);

      // -------------------------------------------------------------------
      // 1. Data Model: Register Property on MeshFace
      // -------------------------------------------------------------------
      if (typeof Property !== "undefined" && typeof MeshFace !== "undefined") {
        vertexColorsProperty = new Property(MeshFace, "object", "vertex_colors", {
          default: {},
        });
      }

      // -------------------------------------------------------------------
      // 2. Rendering: Hook updateGeometry and Patch Shaders
      // -------------------------------------------------------------------
      _hookUpdateGeometry();
      _patchAllMaterials();
      _hookGLTFExport();

      _setupHoverMarker();

      // -------------------------------------------------------------------
      // 3. Toggle Vertex Colors (Eye Icon View Setting as a Flag)
      // -------------------------------------------------------------------
      this.toggleVertexColors = new Toggle("toggle_vertex_colors", {
        name: "Toggle Vertex Colors",
        description: "Show or hide Vertex Colors in the 3D viewport",
        icon: "fa-eye",
        category: "view",
        default: true,
        onChange: () => {
          _updateAllMeshesGeometry();
        },
      });
      MenuBar.addAction(this.toggleVertexColors, "view");

      // -------------------------------------------------------------------
      // 3b. Toggle Ignore Depth (X-Ray / Paint Through Occluded Vertices)
      // -------------------------------------------------------------------
      this.toggleIgnoreDepth = new Toggle("toggle_vertex_paint_ignore_depth", {
        name: "Ignore Depth (Vertex Paint)",
        description: "Paint through occluded vertices ignoring depth/surfaces in front",
        icon: "disabled_visible",
        category: "tools",
        condition: () => _isVertexPaintToolActive(),
        default: false,
        onChange: () => {
          _invalidateCaches();
        },
      });
      MenuBar.addAction(this.toggleIgnoreDepth, "tools");
      MenuBar.addAction(this.toggleIgnoreDepth, "view");

      // -------------------------------------------------------------------
      // 3c. Toggle Buildup / Airbrush (Accumulate Paint within a Single Stroke)
      // -------------------------------------------------------------------
      this.toggleBuildup = new Toggle("toggle_vertex_paint_buildup", {
        name: "Buildup / Airbrush (Vertex Paint)",
        description: "Accumulate paint continuously when moving over vertices within a single stroke",
        icon: "air",
        category: "tools",
        condition: () => _isVertexPaintToolActive(),
        default: false,
      });
      MenuBar.addAction(this.toggleBuildup, "tools");

      // -------------------------------------------------------------------
      // 4. Tool 1: Vertex Paint Tool (Paint Mode Only, Meshes Only)
      // -------------------------------------------------------------------
      this.vertexPaintTool = new Tool("vertex_paint", {
        id: "vertex_paint",
        name: "Vertex Paint Tool",
        icon: "fa-circle-nodes",
        description: "Paint mesh vertices with brush size, falloff, and opacity. Hold Ctrl to erase.",
        category: "tools",
        toolbar: "brush",
        paintTool: false, // Prevents 2D texture pixel grid square box
        cursor: "crosshair",
        selectFace: false,
        transformerMode: "hidden",
        allowed_view_modes: ["textured", "solid", "material", "wireframe"],
        modes: ["paint"],

        brush: {
          size: true,
          softness: true,
          opacity: true,
        },

        onSelect() {
          _setupHoverMarker();
          _suppressCanvasBrushOutline();
          _showBrushOutline(lastPointerPos);

          const refreshSliders = () => {
            if (typeof BarItems !== "undefined") {
              if (BarItems.slider_brush_size && typeof BarItems.slider_brush_size.update === "function") BarItems.slider_brush_size.update();
              if (BarItems.slider_brush_softness && typeof BarItems.slider_brush_softness.update === "function") BarItems.slider_brush_softness.update();
              if (BarItems.slider_brush_opacity && typeof BarItems.slider_brush_opacity.update === "function") BarItems.slider_brush_opacity.update();
            }
          };
          refreshSliders();
          setTimeout(refreshSliders, 0);

          document.addEventListener("pointermove", _updateHoverState);
          document.addEventListener("keydown", _onKeyDown);
          document.addEventListener("keyup", _onKeyUp);
        },

        onUnselect: () => {
          _hideHoverMarker();
          _hideBrushOutline();
          _restoreCanvasBrushOutline();
          document.removeEventListener("pointermove", _updateHoverState);
          document.removeEventListener("keydown", _onKeyDown);
          document.removeEventListener("keyup", _onKeyUp);
        },

        onCanvasClick: (data) => {
          _handleBrushStroke(data);
        },
      });

      // -------------------------------------------------------------------
      // 5. Tool 2: Vertex Paint Bucket (Meshes Only)
      // -------------------------------------------------------------------
      this.vertexBucketTool = new Tool("vertex_bucket", {
        id: "vertex_bucket",
        name: "Vertex Paint Bucket",
        icon: "fa-fill-drip",
        description: "Color selected mesh vertices, faces, or elements in one click.",
        category: "tools",
        toolbar: "brush",
        paintTool: false,
        cursor: "crosshair",
        selectFace: true,
        transformerMode: "hidden",
        allowed_view_modes: ["textured", "solid", "material", "wireframe"],
        modes: ["paint"],

        brush: {
          opacity: true,
        },

        onSelect() {
          _setupHoverMarker();
          _suppressCanvasBrushOutline();

          const refreshSliders = () => {
            if (typeof BarItems !== "undefined") {
              if (BarItems.slider_brush_opacity && typeof BarItems.slider_brush_opacity.update === "function") BarItems.slider_brush_opacity.update();
            }
          };
          refreshSliders();
          setTimeout(refreshSliders, 0);

          document.addEventListener("pointermove", _updateHoverState);
        },

        onUnselect: () => {
          _hideHoverMarker();
          _restoreCanvasBrushOutline();
          document.removeEventListener("pointermove", _updateHoverState);
        },

        onCanvasClick: (data) => {
          _handleBucketFill(data);
        },
      });

      // -------------------------------------------------------------------
      // 6. Tool 3: Vertex Paint Eraser (Meshes Only)
      // -------------------------------------------------------------------
      this.vertexEraserTool = new Tool("vertex_eraser", {
        id: "vertex_eraser",
        name: "Vertex Paint Eraser",
        icon: "fa-eraser",
        description: "Erase mesh vertex colors back to neutral white with brush size and opacity falloff.",
        category: "tools",
        toolbar: "brush",
        paintTool: false,
        cursor: "crosshair",
        selectFace: false,
        transformerMode: "hidden",
        allowed_view_modes: ["textured", "solid", "material", "wireframe"],
        modes: ["paint"],

        brush: {
          size: true,
          softness: true,
          opacity: true,
        },

        onSelect() {
          _setupHoverMarker();
          _suppressCanvasBrushOutline();
          _showBrushOutline(lastPointerPos);

          const refreshSliders = () => {
            if (typeof BarItems !== "undefined") {
              if (BarItems.slider_brush_size && typeof BarItems.slider_brush_size.update === "function") BarItems.slider_brush_size.update();
              if (BarItems.slider_brush_softness && typeof BarItems.slider_brush_softness.update === "function") BarItems.slider_brush_softness.update();
              if (BarItems.slider_brush_opacity && typeof BarItems.slider_brush_opacity.update === "function") BarItems.slider_brush_opacity.update();
            }
          };
          refreshSliders();
          setTimeout(refreshSliders, 0);

          document.addEventListener("pointermove", _updateHoverState);
        },

        onUnselect: () => {
          _hideHoverMarker();
          _hideBrushOutline();
          _restoreCanvasBrushOutline();
          document.removeEventListener("pointermove", _updateHoverState);
        },

        onCanvasClick: (data) => {
          _handleBrushStroke(data, true);
        },
      });

      // Add tools to MenuBar under 'tools'
      MenuBar.addAction(this.vertexPaintTool, "tools");
      MenuBar.addAction(this.vertexBucketTool, "tools");
      MenuBar.addAction(this.vertexEraserTool, "tools");

      // -------------------------------------------------------------------
      // 7. Blockbench Event Synchronization
      // -------------------------------------------------------------------
      const registerBBEvent = (name, handler) => {
        Blockbench.on(name, handler);
        eventListeners.push({ name, handler });
      };

      onUndoRedoHandler = () => {
        _invalidateCaches();
        _updateAllMeshesGeometry();
      };
      registerBBEvent("undo", onUndoRedoHandler);
      registerBBEvent("redo", onUndoRedoHandler);
      registerBBEvent("update_camera_position", _invalidateCaches);
      registerBBEvent("resize_window", _invalidateCaches);

      registerBBEvent("add_texture", (data) => {
        if (data && data.texture && data.texture.material) {
          _patchMaterial(data.texture.material);
        }
      });

      const recompileHandler = () => {
        _invalidateCaches();
        if (typeof Project !== "undefined" && Project) {
          _updateAllMeshesGeometry();
        }
      };
      registerBBEvent("change_view_mode", recompileHandler);
      registerBBEvent("select_project", recompileHandler);

      const projectCloseHandler = () => {
        _invalidateCaches();
        _hideBrushOutline();
        _hideHoverMarker();
      };
      registerBBEvent("unload_project", projectCloseHandler);
      registerBBEvent("close_project", projectCloseHandler);

      // Initial buffer population for open model
      _updateAllMeshesGeometry();
    },

    onunload() {
      eventListeners.forEach(({ name, handler }) => {
        Blockbench.removeListener(name, handler);
      });
      eventListeners = [];
      onUndoRedoHandler = null;

      _invalidateCaches();

      if (pointerTracker) {
        window.removeEventListener("pointermove", pointerTracker);
        pointerTracker = null;
      }
      document.removeEventListener("pointermove", _updateHoverState);
      document.removeEventListener("keydown", _onKeyDown);
      document.removeEventListener("keyup", _onKeyUp);

      _removeHoverMarker();
      _hideBrushOutline();
      _restoreCanvasBrushOutline();

      _unhookUpdateGeometry();
      _unpatchAllMaterials();
      _unhookGLTFExport();

      if (vertexColorsProperty) {
        vertexColorsProperty.delete();
        vertexColorsProperty = null;
      }

      if (this.toggleVertexColors) this.toggleVertexColors.delete();
      if (this.toggleIgnoreDepth) this.toggleIgnoreDepth.delete();
      if (this.toggleBuildup) this.toggleBuildup.delete();
      if (this.vertexPaintTool) this.vertexPaintTool.delete();
      if (this.vertexBucketTool) this.vertexBucketTool.delete();
      if (this.vertexEraserTool) this.vertexEraserTool.delete();

      _cleanupAllMeshesGeometry();
      pluginInstance = null;
    },
  });

  // =======================================================================
  // Rendering Pipeline: updateGeometry Wrapper & Shader Patching
  // =======================================================================

  function _isVertexColorsVisible() {
    if (pluginInstance && pluginInstance.toggleVertexColors) {
      return pluginInstance.toggleVertexColors.value !== false;
    }
    return true;
  }

  function _patchVertexShader(src) {
    if (src.includes("vVpColor")) return src;
    if (!UV_DECL.test(src) || !UV_ASSIGN.test(src)) {
      throw new Error("vertex shader: UV declaration/assignment not found");
    }
    return src
      .replace(UV_DECL, (m) => m + "\nattribute vec3 vp_color;\nvarying vec3 vVpColor;")
      .replace(UV_ASSIGN, (m) => m + "\n\tvVpColor = vp_color;");
  }

  function _patchFragmentShader(src) {
    if (src.includes("vVpColor")) return src;
    const sample = src.match(SAMPLE);
    if (!UV_DECL.test(src) || !sample) {
      throw new Error("fragment shader: UV declaration/texture sample not found");
    }
    return src
      .replace(UV_DECL, (m) => m + "\nvarying vec3 vVpColor;")
      .replace(sample[0], (m) => m + "\n\t" + sample[1] + ".rgb *= vVpColor;");
  }

  function _patchMaterial(material) {
    if (!material || !material.isShaderMaterial || material._vertexColorsPatched) return;
    if (!material.vertexShader || !material.fragmentShader) return;

    try {
      const patchedVert = _patchVertexShader(material.vertexShader);
      const patchedFrag = _patchFragmentShader(material.fragmentShader);

      material._originalVertexShader = material.vertexShader;
      material._originalFragmentShader = material.fragmentShader;

      material.vertexShader = patchedVert;
      material.fragmentShader = patchedFrag;

      // Provide default white for any geometry without vp_color
      material.defaultAttributeValues = Object.assign({}, material.defaultAttributeValues, {
        vp_color: [1.0, 1.0, 1.0],
      });

      material._vertexColorsPatched = true;
      material.needsUpdate = true;
    } catch (err) {
      console.error("Vertex Paint: shader patch failed", err, material.fragmentShader);
    }
  }

  function _unpatchMaterial(material) {
    if (!material || !material._vertexColorsPatched) return;
    if (material._originalVertexShader) material.vertexShader = material._originalVertexShader;
    if (material._originalFragmentShader) material.fragmentShader = material._originalFragmentShader;

    if (material.defaultAttributeValues && material.defaultAttributeValues.vp_color) {
      delete material.defaultAttributeValues.vp_color;
    }

    delete material._originalVertexShader;
    delete material._originalFragmentShader;
    delete material._vertexColorsPatched;
    material.needsUpdate = true;
  }

  function _patchAllMaterials() {
    if (typeof Texture !== "undefined" && Texture.all) {
      Texture.all.forEach((tex) => {
        if (tex && tex.material) _patchMaterial(tex.material);
      });
    }
    if (typeof Canvas !== "undefined" && Canvas.emptyMaterials) {
      Canvas.emptyMaterials.forEach((mat) => {
        if (mat) _patchMaterial(mat);
      });
    }

    // Also patch all existing mesh materials in the project
    const meshes = typeof Mesh !== "undefined" && Mesh.all
      ? Mesh.all
      : (typeof Outliner !== "undefined" && Outliner.elements ? Outliner.elements.filter((el) => el instanceof Mesh) : []);
    meshes.forEach((el) => {
      if (el && el.mesh && el.mesh.material) {
        const mats = Array.isArray(el.mesh.material) ? el.mesh.material : [el.mesh.material];
        mats.forEach((mat) => {
          if (mat) _patchMaterial(mat);
        });
      }
    });
  }

  function _unpatchAllMaterials() {
    if (typeof Texture !== "undefined" && Texture.all) {
      Texture.all.forEach((tex) => {
        if (tex && tex.material) _unpatchMaterial(tex.material);
      });
    }
    if (typeof Canvas !== "undefined" && Canvas.emptyMaterials) {
      Canvas.emptyMaterials.forEach((mat) => {
        if (mat) _unpatchMaterial(mat);
      });
    }

    const meshes = typeof Mesh !== "undefined" && Mesh.all
      ? Mesh.all
      : (typeof Outliner !== "undefined" && Outliner.elements ? Outliner.elements.filter((el) => el instanceof Mesh) : []);
    meshes.forEach((el) => {
      if (el && el.mesh && el.mesh.material) {
        const mats = Array.isArray(el.mesh.material) ? el.mesh.material : [el.mesh.material];
        mats.forEach((mat) => {
          if (mat) _unpatchMaterial(mat);
        });
      }
    });
  }

  function _hookUpdateGeometry() {
    if (typeof Mesh === "undefined" || !Mesh.preview_controller) return;
    if (originalUpdateGeometry) return;

    originalUpdateGeometry = Mesh.preview_controller.updateGeometry;
    Mesh.preview_controller.updateGeometry = function (element, vertex_offsets) {
      originalUpdateGeometry.call(this, element, vertex_offsets);
      _writeVertexColorsToGeometry(element);
    };
  }

  function _unhookUpdateGeometry() {
    if (originalUpdateGeometry && typeof Mesh !== "undefined" && Mesh.preview_controller) {
      Mesh.preview_controller.updateGeometry = originalUpdateGeometry;
      originalUpdateGeometry = null;
    }
  }

  /**
   * Writes per-face vertex colors to Three.js BufferGeometry.
   * Matches the exact face iteration order and <= 2 skip rule of Blockbench's updateGeometry builder.
   */
  function _writeVertexColorsToGeometry(element) {
    if (!element || !(element instanceof Mesh) || !element.faces || !element.mesh || !element.mesh.geometry) return;

    // Ensure mesh materials are patched
    if (element.mesh.material) {
      const mats = Array.isArray(element.mesh.material) ? element.mesh.material : [element.mesh.material];
      mats.forEach((mat) => {
        if (mat && !mat._vertexColorsPatched) {
          _patchMaterial(mat);
        }
      });
    }

    const geo = element.mesh.geometry;
    const positionAttr = geo.attributes.position;
    if (!positionAttr) return;

    const vertexCount = positionAttr.count;
    let colorAttr = geo.attributes.vp_color;
    if (!colorAttr || colorAttr.count !== vertexCount) {
      const colorArray = new Float32Array(vertexCount * 3);
      colorArray.fill(1.0);
      colorAttr = new THREE.BufferAttribute(colorArray, 3);
      geo.setAttribute("vp_color", colorAttr);
    }

    const colorData = colorAttr.array;
    const showColors = _isVertexColorsVisible();

    if (!showColors) {
      colorData.fill(1.0);
      colorAttr.needsUpdate = true;
      return;
    }

    let bufferIndex = 0;

    // Follow the exact same face iteration and skip rule as Blockbench updateGeometry (tris and quads only)
    for (let fkey in element.faces) {
      const face = element.faces[fkey];
      if (!face.vertices || face.vertices.length < 3 || face.vertices.length > 4) continue;

      // Iterate strictly in face.vertices order (matching updateGeometry builder)
      for (let vkey of face.vertices) {
        const c = _getFaceVertexColor(face, vkey);
        if (bufferIndex * 3 + 2 < colorData.length) {
          colorData[bufferIndex * 3 + 0] = c[0];
          colorData[bufferIndex * 3 + 1] = c[1];
          colorData[bufferIndex * 3 + 2] = c[2];
        }
        bufferIndex++;
      }
    }
    colorAttr.needsUpdate = true;
  }

  function _updateAllMeshesGeometry() {
    const meshes = typeof Mesh !== "undefined" && Mesh.all
      ? Mesh.all
      : (typeof Outliner !== "undefined" && Outliner.elements ? Outliner.elements.filter((el) => el instanceof Mesh) : []);
    meshes.forEach((part) => {
      if (part instanceof Mesh && part.faces) {
        _writeVertexColorsToGeometry(part);
      }
    });
  }

  function _cleanupAllMeshesGeometry() {
    const meshes = typeof Mesh !== "undefined" && Mesh.all
      ? Mesh.all
      : (typeof Outliner !== "undefined" && Outliner.elements ? Outliner.elements.filter((el) => el instanceof Mesh) : []);
    meshes.forEach((part) => {
      if (part instanceof Mesh && part.mesh && part.mesh.geometry) {
        if (part.mesh.geometry.attributes.vp_color) {
          delete part.mesh.geometry.attributes.vp_color;
        }
      }
    });
  }

  // =======================================================================
  // Hover & UI Feedback System
  // =======================================================================

  function _setupHoverMarker() {
    if (hoverMarker) {
      if (typeof Canvas !== "undefined" && Canvas.scene && hoverMarker.parent !== Canvas.scene) {
        Canvas.scene.add(hoverMarker);
      }
      return;
    }
    const maxPoints = 600;
    const positions = new Float32Array(maxPoints * 3);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));

    const mat = new THREE.PointsMaterial({
      color: 0x38bdf8, // Bright cyan hover highlight
      size: 11,
      sizeAttenuation: false,
      depthTest: false,
      transparent: true,
      opacity: 1.0,
    });

    hoverMarker = new THREE.Points(geo, mat);
    hoverMarker.renderOrder = 999;
    hoverMarker.visible = false;

    if (typeof Canvas !== "undefined" && Canvas.scene) {
      Canvas.scene.add(hoverMarker);
    }
  }

  function _removeHoverMarker() {
    if (hoverMarker) {
      if (typeof Canvas !== "undefined" && Canvas.scene) {
        Canvas.scene.remove(hoverMarker);
      }
      if (hoverMarker.geometry) hoverMarker.geometry.dispose();
      if (hoverMarker.material) hoverMarker.material.dispose();
      hoverMarker = null;
    }
  }

  function _hideHoverMarker() {
    if (hoverMarker) hoverMarker.visible = false;
  }

  function _suppressCanvasBrushOutline() {
    if (typeof Canvas !== "undefined" && Canvas.brush_outline) {
      if (savedCanvasBrushOutlineVisible === null && "visible" in Canvas.brush_outline) {
        savedCanvasBrushOutlineVisible = Canvas.brush_outline.visible;
      }
      if ("visible" in Canvas.brush_outline) {
        Canvas.brush_outline.visible = false;
      }
      if (Canvas.brush_outline.style) {
        Canvas.brush_outline.style.display = "none";
      }
    }
  }

  function _restoreCanvasBrushOutline() {
    if (typeof Canvas !== "undefined" && Canvas.brush_outline) {
      if ("visible" in Canvas.brush_outline && savedCanvasBrushOutlineVisible !== null) {
        Canvas.brush_outline.visible = savedCanvasBrushOutlineVisible;
      }
      if (Canvas.brush_outline.style && savedCanvasBrushOutlineVisible !== null) {
        Canvas.brush_outline.style.display = savedCanvasBrushOutlineVisible ? "block" : "none";
      }
    }
    savedCanvasBrushOutlineVisible = null;
  }

  function _showBrushOutline(pos) {
    if (!brushOutlineEl) {
      brushOutlineEl = document.createElement("div");
      brushOutlineEl.id = "vertex_brush_outline";
      brushOutlineEl.style.position = "fixed";
      brushOutlineEl.style.pointerEvents = "none";
      brushOutlineEl.style.border = "2px solid rgba(56, 189, 248, 0.85)";
      brushOutlineEl.style.borderRadius = "50%";
      brushOutlineEl.style.transform = "translate(-50%, -50%)";
      brushOutlineEl.style.zIndex = "9999";
      brushOutlineEl.style.display = "none";
      document.body.appendChild(brushOutlineEl);
    }

    const brushSizePx =
      typeof BarItems !== "undefined" && BarItems.slider_brush_size
        ? Math.max(BarItems.slider_brush_size.get(), 1)
        : 10;
    brushOutlineEl.style.width = brushSizePx * 2 + "px";
    brushOutlineEl.style.height = brushSizePx * 2 + "px";

    const currentToolId = typeof Toolbox !== "undefined" && Toolbox.selected ? Toolbox.selected.id : "";
    const isEraserTool = currentToolId === "vertex_eraser";
    const isCtrl = typeof Pressing !== "undefined" && Pressing.overrides.ctrl;
    brushOutlineEl.style.borderColor = isEraserTool || isCtrl ? "rgba(244, 63, 94, 0.85)" : "rgba(56, 189, 248, 0.85)";

    if (pos && typeof pos.clientX === "number") {
      brushOutlineEl.style.left = pos.clientX + "px";
      brushOutlineEl.style.top = pos.clientY + "px";
      brushOutlineEl.style.display = "block";
    }
  }

  function _hideBrushOutline() {
    if (brushOutlineEl) {
      brushOutlineEl.style.display = "none";
    }
  }

  function _onKeyDown(e) {
    if (e.key === "Control" && brushOutlineEl && brushOutlineEl.style.display !== "none") {
      brushOutlineEl.style.borderColor = "rgba(244, 63, 94, 0.85)"; // Rose red for erase
    }
  }

  function _onKeyUp(e) {
    if (e.key === "Control" && brushOutlineEl && brushOutlineEl.style.display !== "none") {
      const currentToolId = typeof Toolbox !== "undefined" && Toolbox.selected ? Toolbox.selected.id : "";
      if (currentToolId === "vertex_paint") {
        brushOutlineEl.style.borderColor = "rgba(56, 189, 248, 0.85)"; // Cyan for paint
      }
    }
  }

  // =======================================================================
  // Phase 3: Occlusion, Raycasting, Screen Caching, and Stroke Math
  // =======================================================================

  function _isIgnoreDepthActive() {
    if (pluginInstance && pluginInstance.toggleIgnoreDepth) {
      return pluginInstance.toggleIgnoreDepth.value === true;
    }
    return false;
  }

  function _isVertexOccluded(mesh, vkey, worldPos, preview) {
    if (_isIgnoreDepthActive()) return false;
    if (!occlusionCache) occlusionCache = new Map();
    const cacheKey = mesh.uuid + "_" + vkey;
    if (occlusionCache.has(cacheKey)) {
      return occlusionCache.get(cacheKey);
    }

    _raycaster.ray.origin.setFromMatrixPosition(preview.camera.matrixWorld);
    _raycaster.ray.direction.copy(worldPos).sub(_raycaster.ray.origin);
    const zDistance = _raycaster.ray.direction.length();
    _raycaster.ray.direction.normalize();

    const intersections = _raycaster.intersectObject(mesh.mesh, false);
    let isOccluded = false;
    if (intersections && intersections.length > 0) {
      if (intersections[0].distance < zDistance - 0.005) {
        isOccluded = true;
      }
    }

    occlusionCache.set(cacheKey, isOccluded);
    return isOccluded;
  }

  function _getMeshScreenVertices(mesh, preview) {
    if (!screenPosCache) screenPosCache = new Map();
    if (screenPosCache.has(mesh)) {
      return screenPosCache.get(mesh);
    }

    const list = [];
    if (!mesh.mesh || mesh.visibility === false || !mesh.vertices) {
      screenPosCache.set(mesh, list);
      return list;
    }

    const tempVec = new THREE.Vector3();
    for (let vkey in mesh.vertices) {
      const raw = mesh.vertices[vkey];
      if (!raw) continue;
      tempVec.fromArray(raw);
      mesh.mesh.localToWorld(tempVec);
      const worldPos = tempVec.clone();
      const screenPos = preview.vectorToScreenPosition(worldPos.clone());
      if (screenPos) {
        list.push({
          vkey,
          sx: screenPos.x,
          sy: screenPos.y,
          worldPos,
        });
      }
    }

    screenPosCache.set(mesh, list);
    return list;
  }

  function _getNormalizedBrushOpacity() {
    if (typeof BarItems === "undefined" || !BarItems.slider_brush_opacity) {
      return 1.0;
    }
    const maxOpacity =
      BarItems.slider_brush_opacity.settings &&
      typeof BarItems.slider_brush_opacity.settings.max === "number"
        ? BarItems.slider_brush_opacity.settings.max
        : typeof settings !== "undefined" &&
          settings.opacity_range &&
          settings.opacity_range.value === "255"
        ? 255
        : 100;
    const currentVal = BarItems.slider_brush_opacity.get();
    return Math.max(0, Math.min(1, currentVal / maxOpacity));
  }

  function _distToSegmentSq(px, py, ax, ay, bx, by) {
    const l2 = (bx - ax) * (bx - ax) + (by - ay) * (by - ay);
    if (l2 === 0) {
      const dx = px - ax;
      const dy = py - ay;
      return dx * dx + dy * dy;
    }
    let t = ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / l2;
    t = Math.max(0, Math.min(1, t));
    const projX = ax + t * (bx - ax);
    const projY = ay + t * (by - ay);
    const dx = px - projX;
    const dy = py - projY;
    return dx * dx + dy * dy;
  }

  function _updateHoverState(event) {
    if (event && typeof event.clientX === "number") {
      lastPointerPos = { clientX: event.clientX, clientY: event.clientY };
    }

    if (
      typeof Project === "undefined" ||
      !Project ||
      !_isVertexPaintToolActive()
    ) {
      _hideHoverMarker();
      _hideBrushOutline();
      return;
    }

    _suppressCanvasBrushOutline();

    const preview = Preview.selected;
    if (!preview) {
      _hideHoverMarker();
      _hideBrushOutline();
      return;
    }

    const currentToolId = Toolbox.selected.id;

    // Update 2D Cursor Brush Outline (Paint or Eraser tool)
    if (brushOutlineEl && (currentToolId === "vertex_paint" || currentToolId === "vertex_eraser")) {
      const brushSizePx =
        typeof BarItems !== "undefined" && BarItems.slider_brush_size
          ? Math.max(BarItems.slider_brush_size.get(), 1)
          : 10;
      brushOutlineEl.style.left = event.clientX + "px";
      brushOutlineEl.style.top = event.clientY + "px";
      brushOutlineEl.style.width = brushSizePx * 2 + "px";
      brushOutlineEl.style.height = brushSizePx * 2 + "px";
      brushOutlineEl.style.display = "block";

      const isEraserTool = currentToolId === "vertex_eraser";
      const isCtrl = event.ctrlKey || (typeof Pressing !== "undefined" && Pressing.overrides.ctrl);
      brushOutlineEl.style.borderColor = isEraserTool || isCtrl ? "rgba(244, 63, 94, 0.85)" : "rgba(56, 189, 248, 0.85)";
    } else if (brushOutlineEl) {
      brushOutlineEl.style.display = "none";
    }

    // Update 3D Hover Marker Points (Meshes Only)
    _setupHoverMarker();

    const previewOffset = $(preview.canvas).offset() || { left: 0, top: 0 };
    const clickPos = [
      event.clientX - previewOffset.left,
      event.clientY - previewOffset.top,
    ];

    const brushSizePx =
      (currentToolId === "vertex_paint" || currentToolId === "vertex_eraser") &&
      typeof BarItems !== "undefined" &&
      BarItems.slider_brush_size
        ? Math.max(BarItems.slider_brush_size.get(), 1)
        : 12;

    const brushSizePxSq = brushSizePx * brushSizePx;

    const targetElements = (
      Outliner.selected && Outliner.selected.length
        ? Outliner.selected
        : Outliner.elements || []
    ).filter((el) => el instanceof Mesh);

    const hoveredPositions = [];

    targetElements.forEach((part) => {
      const screenVerts = _getMeshScreenVertices(part, preview);
      screenVerts.forEach((v) => {
        const dx = v.sx - clickPos[0];
        const dy = v.sy - clickPos[1];
        if (Math.abs(dx) > brushSizePx || Math.abs(dy) > brushSizePx) return;
        const distSq = dx * dx + dy * dy;
        if (distSq <= brushSizePxSq) {
          if (!_isVertexOccluded(part, v.vkey, v.worldPos, preview)) {
            hoveredPositions.push(v.worldPos.x, v.worldPos.y, v.worldPos.z);
          }
        }
      });
    });

    if (hoveredPositions.length > 0 && hoverMarker) {
      const posAttr = hoverMarker.geometry.attributes.position;
      const count = Math.min(hoveredPositions.length / 3, posAttr.count);
      for (let i = 0; i < count * 3; i++) {
        posAttr.array[i] = hoveredPositions[i];
      }
      posAttr.needsUpdate = true;
      hoverMarker.geometry.setDrawRange(0, count);
      hoverMarker.visible = true;
    } else if (hoverMarker) {
      hoverMarker.visible = false;
    }
  }

  // =======================================================================
  // Core Data Model Helpers: Per-Face Vertex Colors
  // =======================================================================

  function _getFaceVertexColor(face, vkey) {
    if (face && face.vertex_colors && face.vertex_colors[vkey] instanceof Array) {
      return face.vertex_colors[vkey];
    }
    return [1.0, 1.0, 1.0];
  }

  function _setFaceVertexColor(face, vkey, rgb) {
    if (!face) return;
    if (!face.vertex_colors || typeof face.vertex_colors !== "object") {
      face.vertex_colors = {};
    }
    face.vertex_colors[vkey] = [
      Math.max(0, Math.min(1, rgb[0])),
      Math.max(0, Math.min(1, rgb[1])),
      Math.max(0, Math.min(1, rgb[2])),
    ];
  }

  function _getActiveColorRGB(useSecondary = false) {
    let hex = "#ffffff";
    if (typeof ColorPanel !== "undefined" && typeof ColorPanel.get === "function") {
      hex = ColorPanel.get(useSecondary);
    }
    return _hexToRgb(hex);
  }

  function _hexToRgb(hex) {
    if (!hex || typeof hex !== "string") return [1.0, 1.0, 1.0];
    let c = hex.replace("#", "");
    if (c.length === 3) {
      c = c.split("").map((char) => char + char).join("");
    }
    const num = parseInt(c, 16);
    if (isNaN(num)) return [1.0, 1.0, 1.0];
    return [
      ((num >> 16) & 255) / 255,
      ((num >> 8) & 255) / 255,
      (num & 255) / 255,
    ];
  }

  function _isVertexPaintToolActive() {
    if (typeof Modes !== "undefined" && !Modes.paint) return false;
    return (
      typeof Toolbox !== "undefined" &&
      Toolbox.selected &&
      (Toolbox.selected.id === "vertex_paint" ||
        Toolbox.selected.id === "vertex_bucket" ||
        Toolbox.selected.id === "vertex_eraser")
    );
  }

  function _isBuildupActive() {
    if (pluginInstance && pluginInstance.toggleBuildup) {
      return pluginInstance.toggleBuildup.value === true;
    }
    return false;
  }

  // =======================================================================
  // Tool 1 & Tool 3: Brush & Eraser Stroke Handling (Meshes Only)
  // =======================================================================
  function _handleBrushStroke(data, isEraserTool = false) {
    const preview = Preview.selected;
    if (!preview) return;

    let targetElements = [];
    if (data.element && data.element instanceof Mesh) {
      targetElements = [data.element];
    } else if (Outliner.selected && Outliner.selected.length) {
      targetElements = Outliner.selected.filter((el) => el instanceof Mesh);
    } else {
      targetElements = (Outliner.elements || []).filter((el) => el instanceof Mesh);
    }

    if (!targetElements.length) return;

    Undo.initEdit({ elements: targetElements });

    const getPosFromEvent = (e) => {
      const previewOffset = $(preview.canvas).offset() || { left: 0, top: 0 };
      return [e.clientX - previewOffset.left, e.clientY - previewOffset.top];
    };

    let lastPos = data.event ? getPosFromEvent(data.event) : [0, 0];
    let lastDabPos = lastPos.slice();
    let isFirstDab = true;
    const isBuildup = _isBuildupActive();
    const strokeState = new Map(); // part.uuid + "_" + fkey + "_" + vkey -> { orig: [r,g,b], s: 0 }

    let isEraseStroke = false;

    const draw = (event, clickData) => {
      const mouseEvent = event || (clickData ? clickData.event : null);
      if (!mouseEvent) return;

      const currentPos = getPosFromEvent(mouseEvent);

      const rawBrushSize =
        typeof BarItems !== "undefined" && BarItems.slider_brush_size
          ? BarItems.slider_brush_size.get()
          : 25;
      const brushSizePx = Math.max(rawBrushSize, 1);
      const brushSizePxSq = brushSizePx * brushSizePx;

      // Spacing check for buildup / airbrush mode to prevent click-plus-jitter doubling
      if (isBuildup && !isFirstDab) {
        const dx = currentPos[0] - lastDabPos[0];
        const dy = currentPos[1] - lastDabPos[1];
        const minSpacing = Math.max(3, brushSizePx * 0.25);
        if (dx * dx + dy * dy < minSpacing * minSpacing) {
          lastPos = currentPos;
          _updateHoverState(mouseEvent);
          return;
        }
      }
      lastDabPos = currentPos.slice();
      isFirstDab = false;

      const useSecondaryColor =
        mouseEvent.altKey || (typeof Pressing !== "undefined" && Pressing.overrides.alt);
      const isCtrlEraser =
        mouseEvent.ctrlKey || (typeof Pressing !== "undefined" && Pressing.overrides.ctrl);

      const isErasing = isEraserTool || isCtrlEraser;
      if (isErasing) isEraseStroke = true;

      // Eraser sets target color to neutral white [1, 1, 1]
      const targetRGB = isErasing ? [1.0, 1.0, 1.0] : _getActiveColorRGB(useSecondaryColor);

      const softnessFactor =
        typeof BarItems !== "undefined" && BarItems.slider_brush_softness
          ? BarItems.slider_brush_softness.get() / 100
          : 0.5;

      const opacityFactor = _getNormalizedBrushOpacity();

      // Bounding box for the swept segment expanded by brushSizePx
      const minX = Math.min(lastPos[0], currentPos[0]) - brushSizePx;
      const maxX = Math.max(lastPos[0], currentPos[0]) + brushSizePx;
      const minY = Math.min(lastPos[1], currentPos[1]) - brushSizePx;
      const maxY = Math.max(lastPos[1], currentPos[1]) + brushSizePx;

      targetElements.forEach((part) => {
        if (!part.mesh || !part.vertices || !part.faces) return;
        let modified = false;

        const screenVerts = _getMeshScreenVertices(part, preview);
        screenVerts.forEach((v) => {
          // 1. Cull vertices by screen bounding box & radius first
          if (v.sx < minX || v.sx > maxX || v.sy < minY || v.sy > maxY) {
            return;
          }

          const distSq = _distToSegmentSq(
            v.sx,
            v.sy,
            lastPos[0],
            lastPos[1],
            currentPos[0],
            currentPos[1]
          );
          if (distSq > brushSizePxSq) {
            return;
          }

          // 2. Cached raycast occlusion check second (unless ignore depth is toggled)
          if (_isVertexOccluded(part, v.vkey, v.worldPos, preview)) {
            return;
          }

          const distPx = Math.sqrt(distSq);
          let falloff = 1.0;
          if (softnessFactor > 0) {
            const innerRadius = brushSizePx * (1.0 - softnessFactor);
            if (distPx > innerRadius) {
              const t = (distPx - innerRadius) / (brushSizePx - innerRadius);
              falloff = 1.0 - Math.min(Math.max(t, 0), 1);
              falloff = falloff * falloff * (3 - 2 * falloff);
            }
          }

          const strokeAlpha = falloff * opacityFactor;
          if (strokeAlpha <= 0) return;

          // Apply per-face color to every face referencing this vertex key
          for (let fkey in part.faces) {
            const face = part.faces[fkey];
            if (face.vertices && face.vertices.includes(v.vkey)) {
              if (isBuildup) {
                // Buildup / Airbrush mode: dabs accumulate on the current color
                const currColor = _getFaceVertexColor(face, v.vkey);
                const newColor = [
                  currColor[0] + (targetRGB[0] - currColor[0]) * strokeAlpha,
                  currColor[1] + (targetRGB[1] - currColor[1]) * strokeAlpha,
                  currColor[2] + (targetRGB[2] - currColor[2]) * strokeAlpha,
                ];
                _setFaceVertexColor(face, v.vkey, newColor);
              } else {
                // Standard capped stroke: remember orig color at stroke start and cap strength at strongest dab
                const k = part.uuid + "_" + fkey + "_" + v.vkey;
                let st = strokeState.get(k);
                if (!st) {
                  st = { orig: _getFaceVertexColor(face, v.vkey).slice(), s: 0 };
                  strokeState.set(k, st);
                }
                st.s = Math.max(st.s, strokeAlpha);
                const newColor = [
                  st.orig[0] + (targetRGB[0] - st.orig[0]) * st.s,
                  st.orig[1] + (targetRGB[1] - st.orig[1]) * st.s,
                  st.orig[2] + (targetRGB[2] - st.orig[2]) * st.s,
                ];
                _setFaceVertexColor(face, v.vkey, newColor);
              }
              modified = true;
            }
          }
        });

        if (modified) {
          _writeVertexColorsToGeometry(part);
        }
      });

      lastPos = currentPos;
      _updateHoverState(mouseEvent);
    };

    const stop = () => {
      document.removeEventListener("pointermove", draw);
      document.removeEventListener("pointerup", stop);
      Undo.finishEdit(isEraserTool ? "Vertex Paint Eraser" : (isEraseStroke ? "Vertex Erase" : "Vertex Paint Tool"));
    };

    document.addEventListener("pointermove", draw);
    document.addEventListener("pointerup", stop);
    draw(data.event, data);
  }

  // =======================================================================
  // Tool 2: Bucket Fill Handling (Meshes Only)
  // =======================================================================
  function _handleBucketFill(data) {
    let targetElements = [];
    if (data.element && data.element instanceof Mesh) {
      targetElements = [data.element];
    } else if (Outliner.selected && Outliner.selected.length) {
      targetElements = Outliner.selected.filter((el) => el instanceof Mesh);
    } else {
      targetElements = (Outliner.elements || []).filter((el) => el instanceof Mesh);
    }

    if (!targetElements.length) return;

    Undo.initEdit({ elements: targetElements });

    const useSecondaryColor = data.event
      ? data.event.altKey || (typeof Pressing !== "undefined" && Pressing.overrides.alt)
      : false;
    const targetRGB = _getActiveColorRGB(useSecondaryColor);
    const opacityFactor = _getNormalizedBrushOpacity();

    targetElements.forEach((part) => {
      if (!part.mesh || !part.faces || !part.vertices) return;

      const selectedVerts = part.getSelectedVertices ? part.getSelectedVertices() : [];
      const selectedFaces = part.getSelectedFaces ? part.getSelectedFaces() : [];

      if (selectedFaces.length > 0) {
        // Color specific selected faces
        selectedFaces.forEach((fkey) => {
          const face = part.faces[fkey];
          if (face && face.vertices) {
            face.vertices.forEach((vkey) => {
              const currColor = _getFaceVertexColor(face, vkey);
              const newColor = [
                currColor[0] + (targetRGB[0] - currColor[0]) * opacityFactor,
                currColor[1] + (targetRGB[1] - currColor[1]) * opacityFactor,
                currColor[2] + (targetRGB[2] - currColor[2]) * opacityFactor,
              ];
              _setFaceVertexColor(face, vkey, newColor);
            });
          }
        });
      } else if (selectedVerts.length > 0) {
        // Color all faces sharing selected vertices
        selectedVerts.forEach((vkey) => {
          for (let fkey in part.faces) {
            const face = part.faces[fkey];
            if (face.vertices && face.vertices.includes(vkey)) {
              const currColor = _getFaceVertexColor(face, vkey);
              const newColor = [
                currColor[0] + (targetRGB[0] - currColor[0]) * opacityFactor,
                currColor[1] + (targetRGB[1] - currColor[1]) * opacityFactor,
                currColor[2] + (targetRGB[2] - currColor[2]) * opacityFactor,
              ];
              _setFaceVertexColor(face, vkey, newColor);
            }
          }
        });
      } else if (data.face && data.face.vertices) {
        // Clicked a single face
        data.face.vertices.forEach((vkey) => {
          const currColor = _getFaceVertexColor(data.face, vkey);
          const newColor = [
            currColor[0] + (targetRGB[0] - currColor[0]) * opacityFactor,
            currColor[1] + (targetRGB[1] - currColor[1]) * opacityFactor,
            currColor[2] + (targetRGB[2] - currColor[2]) * opacityFactor,
          ];
          _setFaceVertexColor(data.face, vkey, newColor);
        });
      } else {
        // Color entire mesh (all faces)
        for (let fkey in part.faces) {
          const face = part.faces[fkey];
          if (face.vertices) {
            face.vertices.forEach((vkey) => {
              const currColor = _getFaceVertexColor(face, vkey);
              const newColor = [
                currColor[0] + (targetRGB[0] - currColor[0]) * opacityFactor,
                currColor[1] + (targetRGB[1] - currColor[1]) * opacityFactor,
                currColor[2] + (targetRGB[2] - currColor[2]) * opacityFactor,
              ];
              _setFaceVertexColor(face, vkey, newColor);
            });
          }
        }
      }

      _writeVertexColorsToGeometry(part);
    });

    Undo.finishEdit("Vertex Paint Bucket");
  }

  // =======================================================================
  // Phase 4: glTF Exporter Pipeline Hook
  // =======================================================================

  function _sRGBToLinear(c) {
    return c < 0.04045 ? c * (1.0 / 12.92) : Math.pow((c + 0.055) * (1.0 / 1.055), 2.4);
  }

  function _hookGLTFExport() {
    if (typeof Codecs !== "undefined" && Codecs.gltf && !originalGLTFCompile) {
      originalGLTFCompile = Codecs.gltf.compile;
      Codecs.gltf.compile = async function (options) {
        exportingVC = true;
        try {
          return await originalGLTFCompile.apply(this, arguments);
        } finally {
          exportingVC = false;
        }
      };
    }

    if (typeof THREE !== "undefined" && THREE.GLTFExporter && !originalGLTFParse) {
      originalGLTFParse = THREE.GLTFExporter.prototype.parse;
      THREE.GLTFExporter.prototype.parse = function (input, onDone, options) {
        if (!exportingVC) {
          return originalGLTFParse.apply(this, arguments);
        }

        options = Object.assign({}, options, { exportFaceColors: true });

        const restorations = [];
        const scenes = Array.isArray(input) ? input : [input];

        try {
          scenes.forEach((root) => {
            if (!root || typeof root.traverse !== "function") return;
            root.traverse((obj) => {
              if (!obj || !obj.isMesh || !obj.geometry) return;
              const geo = obj.geometry;
              if (!geo.attributes) return;

              const originalColorAttr = geo.attributes.color || null;
              const originalVpColorAttr = geo.attributes.vp_color || null;

              // Stash and delete any existing color attribute (prevent stale weight paint leak)
              delete geo.attributes.color;

              if (originalVpColorAttr) {
                const posCount = geo.attributes.position ? geo.attributes.position.count : 0;
                if (originalVpColorAttr.count !== posCount) {
                  console.warn(
                    `Vertex Paint: vp_color count (${originalVpColorAttr.count}) does not match position count (${posCount}), skipping`,
                    obj
                  );
                  // Remove vp_color so it is not exported as custom _VP_COLOR
                  delete geo.attributes.vp_color;
                  restorations.push({ geo, originalColorAttr, originalVpColorAttr, swappedColor: false });
                  return;
                }

                // Check if the geometry has non-white vp_color
                const vpArray = originalVpColorAttr.array;
                let hasNonWhite = false;
                for (let i = 0; i < vpArray.length; i++) {
                  if (Math.abs(vpArray[i] - 1.0) > 0.001) {
                    hasNonWhite = true;
                    break;
                  }
                }

                // Remove vp_color so it is not exported as custom _VP_COLOR
                delete geo.attributes.vp_color;

                if (hasNonWhite) {
                  const linearArray = new Float32Array(vpArray.length);
                  for (let i = 0; i < vpArray.length; i++) {
                    linearArray[i] = _sRGBToLinear(vpArray[i]);
                  }
                  const newColorAttr = new THREE.BufferAttribute(linearArray, 3);
                  geo.setAttribute("color", newColorAttr);
                  restorations.push({ geo, originalColorAttr, originalVpColorAttr, swappedColor: true });
                } else {
                  restorations.push({ geo, originalColorAttr, originalVpColorAttr, swappedColor: false });
                }
              } else if (originalColorAttr) {
                restorations.push({ geo, originalColorAttr, originalVpColorAttr: null, swappedColor: false });
              }
            });
          });

          return originalGLTFParse.call(this, input, onDone, options);
        } finally {
          // Restore everything immediately after the synchronous parse call
          restorations.forEach(({ geo, originalColorAttr, originalVpColorAttr, swappedColor }) => {
            if (swappedColor) {
              delete geo.attributes.color;
            }
            if (originalColorAttr) {
              geo.setAttribute("color", originalColorAttr);
            }
            if (originalVpColorAttr) {
              geo.setAttribute("vp_color", originalVpColorAttr);
            }
          });
        }
      };
    }
  }

  function _unhookGLTFExport() {
    if (originalGLTFCompile && typeof Codecs !== "undefined" && Codecs.gltf) {
      Codecs.gltf.compile = originalGLTFCompile;
      originalGLTFCompile = null;
    }
    if (originalGLTFParse && typeof THREE !== "undefined" && THREE.GLTFExporter) {
      THREE.GLTFExporter.prototype.parse = originalGLTFParse;
      originalGLTFParse = null;
    }
    exportingVC = false;
  }
})();
