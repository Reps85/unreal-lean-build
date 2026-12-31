# Blueprints as text, in one Python script

Tried in UE 5.9. Run these with `ue py`.

- Assets: `unreal.BlueprintFactory` with `parent_class`. Components: `SubobjectDataSubsystem.add_new_subobject`, then `SubobjectDataBlueprintFunctionLibrary.get_associated_object` to set its mesh and place. Variables: `BlueprintEditorLibrary.add_member_variable`.
- Graphs: `await call_tool('BlueprintToolsets.BlueprintDslToolset.Write', assetPath='/Game/X/BP_A', scope='', dsl='...')` writes whole events as text, and `Read` shows them. Then `BlueprintToolsets.BlueprintToolset.CompileBlueprint` with `blueprint=<asset>`. `Docs` is 32,000 characters: search in the file that `ue` saves instead of reading it all.
- Reading a variable needs brackets, and calls on an object need pin names:

```
(event `self.ReceiveBeginPlay`
  (`Actor.EnableInput` :`self` self :`PlayerController` (`GameplayStatics.GetPlayerController` 0)))
(event `Key|E` :consume false (params (Key))
  (:`Pressed` (set `self.bOpen` (not (`self.bOpen`)))))
(event `self.ReceiveTick` (params (DeltaSeconds))
  (if (`self.bOpen`)
    (`PrimitiveComponent.SetMaterial` :`self` (`self.Panel`) :`ElementIndex` 0 :`Material` "/Game/X/MI_On.MI_On")
    (else (`PrimitiveComponent.SetMaterial` :`self` (`self.Panel`) :`ElementIndex` 0 :`Material` "/Game/X/MI_Off.MI_Off"))))
```

- `select` takes `bool`, not `Boolean`, and cannot choose between asset paths: use `if` and `else`.
- Keys in an actor: call `EnableInput` in BeginPlay, as above. Setting `auto_receive_input` on the class from Python does not reach placed actors.
